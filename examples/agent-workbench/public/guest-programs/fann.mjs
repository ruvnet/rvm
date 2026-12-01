// Guest-side inference and training with the ruv-fann WASM backend.
import { createInterface } from "node:readline";
import { loadRuntime } from "/opt/rvm/node_modules/ruv-fann/src/index.js";

const runtime = await loadRuntime({ simd: "auto" });
let model = {
  schema: "ruv-fann.dense-layers/1",
  layers: [
    {
      inputs: 1,
      outputs: 1,
      weights: [2],
      bias: [1],
      activation: "Linear",
      steepness: 1,
    },
  ],
};
let network = runtime.prepare(model, { maxRows: 64 });
const help = "predict 1 2 3 | train [[1,2],[2,4]] | model | .exit";
const io = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});
console.log(
  "ruv-fann ready (" + runtime.backend + "). Initial model: y = 2x + 1.",
);
console.log(help);
try {
  for await (const raw of io) {
    const line = raw.trim();
    if (line === ".exit") break;
    try {
      if (Buffer.byteLength(line) > 4096)
        throw Error("Use up to 4 KiB per command.");
      if (line.startsWith("predict ")) {
        const inputs = line.slice(8).trim().split(/\s+/).map(Number);
        if (inputs.length > 64 || inputs.some((x) => !Number.isFinite(x)))
          throw Error("Enter 1 to 64 finite numbers.");
        console.log(
          "Prediction: " +
            JSON.stringify(
              Array.from(network.predict(Float64Array.from(inputs))),
            ),
        );
      } else if (line.startsWith("train ")) {
        const pairs = JSON.parse(line.slice(6));
        if (
          !Array.isArray(pairs) ||
          !pairs.length ||
          pairs.length > 64 ||
          !pairs.every(
            (p) =>
              Array.isArray(p) && p.length === 2 && p.every(Number.isFinite),
          )
        )
          throw Error("Enter 1 to 64 [input,target] pairs.");
        const result = runtime.train(model, {
          inputs: Float64Array.from(pairs, (p) => p[0]),
          targets: Float64Array.from(pairs, (p) => p[1]),
          rows: pairs.length,
          epochs: 100,
          learningRate: 0.02,
          optimizer: "adamw",
        });
        const replacement = runtime.prepare(result.model, { maxRows: 64 });
        network.dispose();
        network = replacement;
        model = result.model;
        console.log(
          "Training: " +
            JSON.stringify({
              epochs: 100,
              initialLoss: result.initialLoss,
              finalLoss: result.finalLoss,
            }),
        );
      } else if (line === "model") console.log(JSON.stringify(model));
      else console.log(help);
    } catch (error) {
      console.error("ruv-fann:", error.message);
    }
  }
} finally {
  network.dispose();
  io.close();
}
