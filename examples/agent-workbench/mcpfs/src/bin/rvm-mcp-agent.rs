// Process-scoped MCP projection for a live guest mount. The fixed driver invokes
// the already-open tool fd, so an unmount cannot substitute an executable path.
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    os::fd::AsRawFd,
    process::{Command, Stdio},
};

const ROOT: &str = "/usr/local/lib/rvm-mcpfs";
const MOUNT: &str = "/mnt/cognitum";
const EPISODE: &str = "episode://fixture/demo";
const SKILL: &str = "skill://fixture/inspect/SKILL.md";
const LIMIT: u64 = 16 * 1024;
type RpcError = (i32, &'static str);
const EXPIRED: RpcError = (-32001, "Mount session expired");

struct Session {
    mount_id: u64,
    generation: String,
}

impl Session {
    fn live(&self) -> Result<(), RpcError> {
        let current =
            fs::read_to_string(format!("{ROOT}/current-generation")).map_err(|_| EXPIRED)?;
        if current.trim_end() != self.generation {
            return Err(EXPIRED);
        }
        Ok(())
    }

    fn open(&self, path: &str) -> Result<File, RpcError> {
        self.live()?;
        let file = File::open(format!("{MOUNT}/{path}")).map_err(|_| EXPIRED)?;
        let info = fs::read_to_string(format!("/proc/self/fdinfo/{}", file.as_raw_fd()))
            .map_err(|_| EXPIRED)?;
        let id = info
            .lines()
            .find_map(|line| line.strip_prefix("mnt_id:"))
            .and_then(|s| s.trim().parse::<u64>().ok());
        if id != Some(self.mount_id) {
            return Err(EXPIRED);
        }
        self.live()?;
        Ok(file)
    }

    fn request(&self, method: &str, p: &Value) -> Result<Value, RpcError> {
        self.live()?;
        match method {
            "initialize" => {
                let protocol = p["protocolVersion"]
                    .as_str()
                    .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26" | "2025-06-18"))
                    .unwrap_or("2025-11-25");
                Ok(
                    json!({"protocolVersion":protocol,"capabilities":{"resources":{},"tools":{}},
                    "serverInfo":{"name":"rvm-mounted-fixture","version":"1"}}),
                )
            }
            "ping" => Ok(json!({})),
            "resources/list" => Ok(json!({"resources":[
                {"uri":EPISODE,"name":"Demo episode","mimeType":"text/plain"},
                {"uri":SKILL,"name":"Inspect a fixture episode","mimeType":"text/markdown"}]})),
            "resources/templates/list" => Ok(json!({"resourceTemplates":[]})),
            "resources/read" => {
                let uri = p["uri"].as_str().ok_or((-32602, "Resource URI required"))?;
                let (path, mime) = match uri {
                    EPISODE => ("resources/episode/fixture/demo", "text/plain"),
                    SKILL => ("skills/fixture/inspect/SKILL.md", "text/markdown"),
                    _ => return Err((-32002, "Resource unavailable")),
                };
                let mut text = String::new();
                self.open(path)?
                    .take(LIMIT + 1)
                    .read_to_string(&mut text)
                    .map_err(|_| (-32002, "Resource read failed"))?;
                if text.len() as u64 > LIMIT {
                    return Err((-32002, "Resource too large"));
                }
                self.live()?;
                Ok(json!({"contents":[{"uri":uri,"mimeType":mime,"text":text}]}))
            }
            "tools/list" => Ok(json!({"tools":[{"name":"read_episode",
                "description":"Read an episode through the scoped guest mount.",
                "inputSchema":{"type":"object","required":["id","sequence"],"additionalProperties":false,
                    "properties":{"id":{"type":"string"},"sequence":{"type":"integer"}}}}]})),
            "tools/call" if p["name"] == "read_episode" => {
                let args = p["arguments"]
                    .as_object()
                    .ok_or((-32602, "Object arguments required"))?;
                let tool = self.open("tools/read_episode")?;
                let result = Command::new("/usr/bin/timeout")
                    .args([
                        "-k",
                        "1",
                        "10",
                        &format!("{ROOT}/mcpfs-fusefs"),
                        "invoke",
                        "/proc/self/fd/0",
                    ])
                    .arg(Value::Object(args.clone()).to_string())
                    .stdin(Stdio::from(tool))
                    .output()
                    .map_err(|_| (-32603, "Tool invocation failed"))?;
                self.live()?;
                if result.status.success() {
                    let text = std::str::from_utf8(&result.stdout)
                        .map_err(|_| (-32603, "Invalid tool result"))?;
                    return Ok(json!({"content":[{"type":"text","text":text}]}));
                }
                if result.status.code() == Some(1)
                    && [result.stdout, result.stderr]
                        .iter()
                        .any(|out| String::from_utf8_lossy(out).contains("DENIED_FIXTURE_SCOPE"))
                {
                    return Ok(
                        json!({"isError":true,"content":[{"type":"text","text":"DENIED_FIXTURE_SCOPE"}]}),
                    );
                }
                Err((-32603, "Mounted tool failed"))
            }
            "tools/call" => Err((-32602, "Unknown tool")),
            _ => Err((-32601, "Method unavailable")),
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mount_id: u64 = args.next().ok_or("Missing mount ID")?.parse()?;
    let generation = args.next().ok_or("Missing mount generation")?;
    if mount_id == 0 || generation.is_empty() || args.next().is_some() {
        return Err("Invalid mount session".into());
    }
    let session = Session {
        mount_id,
        generation,
    };
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut frame = Vec::new();
    loop {
        frame.clear();
        let n = (&mut input).take(LIMIT + 1).read_until(b'\n', &mut frame)?;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > LIMIT {
            return Err("MCP request too large".into());
        }
        let (id, result) = match serde_json::from_slice::<Value>(&frame) {
            Ok(v) if v.get("id").is_none() => continue,
            Ok(v) => (
                v["id"].clone(),
                session.request(v["method"].as_str().unwrap_or(""), &v["params"]),
            ),
            Err(_) => (Value::Null, Err((-32700, "Invalid JSON"))),
        };
        let reply = match result {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err((code, message)) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
            }
        };
        serde_json::to_writer(&mut output, &reply)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}
