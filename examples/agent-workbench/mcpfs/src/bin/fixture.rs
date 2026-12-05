use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};

const EPISODE: &str = "episode://fixture/demo";
const SKILL: &str = "skill://fixture/inspect/SKILL.md";
const MAX_LINE: u64 = 16 * 1024;

fn catalog(key: &str, entries: Value) -> Value {
    json!({ "resultType":"complete", "ttlMs":0, "cacheScope":"private", key:entries })
}

fn dispatch(method: &str, params: &Value) -> Result<Value, (i32, &'static str)> {
    let capabilities = json!({"resources":{}, "tools":{}});
    match method {
        "initialize" => Ok(
            json!({"protocolVersion":"2025-11-25", "capabilities":capabilities,
            "serverInfo":{"name":"rvm-wasm-fixture","version":"1"}}),
        ),
        "server/discover" => Ok(
            json!({"resultType":"complete","ttlMs":0,"cacheScope":"private",
            "supportedVersions":["2026-07-28"], "capabilities":capabilities}),
        ),
        "resources/list" => Ok(catalog(
            "resources",
            json!([
            {"uri":EPISODE,"name":"demo"}, {"uri":SKILL,"name":"SKILL.md"}]),
        )),
        "resources/read" => {
            let uri = &params["uri"];
            let text = match uri.as_str() {
                Some(EPISODE) => "RVM fixture episode 1\n",
                Some(SKILL) => "# Inspect a fixture episode\n",
                _ => return Err((-32002, "Resource unavailable")),
            };
            Ok(catalog("contents", json!([{"uri":uri,"text":text}])))
        }
        "tools/list" => Ok(catalog(
            "tools",
            json!([{"name":"read_episode",
            "description":"Read the demo episode in the local fixture.",
            "inputSchema":{"type":"object","required":["id","sequence"],"additionalProperties":false,
                "properties":{"id":{"type":"string"},"sequence":{"type":"integer"}}}}]),
        )),
        "tools/call" => {
            let args = &params["arguments"];
            let sequence = args["sequence"].as_u64();
            let allowed = params["name"] == "read_episode"
                && args["id"] == "demo"
                && args.as_object().is_some_and(|obj| obj.len() == 2);
            match sequence.filter(|n| allowed && *n < 100) {
                Some(n) => Ok(json!({"resultType":"complete","content":[
                    {"type":"text","text":format!("episode:demo:{n}")}]})),
                None => Ok(json!({"resultType":"complete","isError":true,"content":[
                    {"type":"text","text":"DENIED_FIXTURE_SCOPE"}]})),
            }
        }
        _ => Err((-32601, "Method unavailable")),
    }
}

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut frame = Vec::new();
    loop {
        frame.clear();
        let size = (&mut input)
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut frame)?;
        if size == 0 {
            return Ok(());
        }
        if size as u64 > MAX_LINE {
            return Err(io::Error::other("MCP frame too large"));
        }
        let reply = match serde_json::from_slice::<Value>(&frame) {
            Ok(req) if req.get("id").is_none() => continue,
            Ok(req) => match dispatch(req["method"].as_str().unwrap_or(""), &req["params"]) {
                Ok(result) => json!({"jsonrpc":"2.0","id":req["id"],"result":result}),
                Err((code, message)) => {
                    json!({"jsonrpc":"2.0","id":req["id"],"error":{"code":code,"message":message}})
                }
            },
            Err(_) => {
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON"}})
            }
        };
        serde_json::to_writer(&mut output, &reply)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}
