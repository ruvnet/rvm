import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  SuccessionLedger,
  createAnchor,
  digest,
  endorse,
  identity,
  proposal,
  verifyHistory,
} from "./ledger.mjs";

const [cmd, ...args] = process.argv.slice(2);
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
function run() {
  if (cmd === "keygen") {
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(
      args[0],
      pair.privateKey.export({ format: "pem", type: "pkcs8" }),
      { mode: 0o600, flag: "wx" },
    );
    return identity(pair.publicKey);
  }
  if (cmd === "sign") {
    if (
      ![
        "publisher",
        "steward",
        "incomingPublisher",
        "incomingSteward",
      ].includes(args[1])
    )
      throw Error("Unknown signing role");
    return endorse(
      read(args[0]),
      args[1],
      createPrivateKey(readFileSync(args[2])),
    );
  }
  if (cmd === "verify") {
    return verifyHistory(read(args[0]), {
      expectedAnchor: args[1],
      expectedTip: args[2],
    });
  }
  const [file, ...params] = args;
  if (!file) throw Error("Supply an explicit local ledger path");
  const db = new SuccessionLedger(file);
  try {
    switch (cmd) {
      case "init": {
        const [steward, publisher, checkpoint] = params;
        const anchor = createAnchor({
          steward,
          publisher,
          checkpoint: checkpoint && read(checkpoint),
        });
        return { anchor: digest(anchor), state: db.bootstrap(anchor) };
      }
      case "propose":
        return proposal(db.state(), read(params[0]));
      case "apply":
        return db.apply(read(params[0]));
      case "status":
        return db.state();
      case "export":
        return db.exportHistory();
      case "receive":
        return db.receive(read(params[0]), {
          home: params[1],
          expectedAnchor: params[2],
          expectedHandoff: params[3],
        });
      default:
        throw Error(
          "Expected init, status, keygen, propose, sign, apply, export, verify or receive",
        );
    }
  } finally {
    db.close();
  }
}
try {
  const output = run();
  console.log(typeof output === "string" ? output : JSON.stringify(output));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
