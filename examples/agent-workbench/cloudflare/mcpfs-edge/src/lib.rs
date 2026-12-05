use worker::*;

const ORIGIN: &str = "https://rvm-agent-workbench.ruv.workers.dev";
const UI: &str = "/ui/236894a4eb78cf8f0cd49486ecb39af4e016f0a54000fd608407c0d3d7479c43";
const RELEASE: &str = "/hot/6b62315027d533f6477c8e93d04bd4e9ee4a64061b279ee9405221b7f791bae1.json";

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn upstream(path: &str) -> Option<String> {
    match path.strip_prefix('/')?.split_once('/')? {
        ("kernel" | "terminal" | "fit" | "rvf" | "guest-packages", _) => {
            Some(format!("{UI}{path}"))
        }
        ("images", rest) => {
            let (hash, name) = rest.split_once('/')?;
            (digest(hash) && matches!(name, "debian.erofs" | "tools.erofs"))
                .then(|| path.to_owned())
        }
        ("hot", rest) => {
            let (hash, ext) = rest.rsplit_once('.')?;
            (digest(hash) && matches!(ext, "gz" | "json")).then(|| path.to_owned())
        }
        _ => None,
    }
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _: Context) -> Result<Response> {
    let method = req.method();
    if !matches!(method, Method::Get | Method::Head) {
        let mut res = Response::error("Method unavailable", 405)?;
        res.headers_mut().set("Allow", "GET, HEAD")?;
        return Ok(res);
    }
    let path = req.path();
    let mut res = if let Some(route) = upstream(&path) {
        let mut forward = Request::new(&format!("{ORIGIN}{route}"), method.clone())?;
        for name in ["Range", "If-Range", "If-None-Match"] {
            if let Some(value) = req.headers().get(name)? {
                forward.headers_mut()?.set(name, &value)?;
            }
        }
        env.service("WORKBENCH")?.fetch_request(forward).await?
    } else {
        env.assets("ASSETS")?.fetch_request(req).await?
    };

    // Runtime and disk bodies remain streaming. Only the small workspace HTML is rewritten.
    let headers: Headers = res.headers().entries().collect();
    if path == "/" && method == Method::Get && res.status_code() == 200 {
        let meta = format!(r#"<meta name="rvm-release" content="{RELEASE}"></head>"#);
        let html = res.text().await?.replacen("</head>", &meta, 1);
        for name in ["Content-Length", "Content-Encoding", "ETag"] {
            headers.delete(name)?;
        }
        res = Response::from_html(html)?;
    }
    headers.set("Cross-Origin-Opener-Policy", "same-origin")?;
    headers.set("Cross-Origin-Embedder-Policy", "require-corp")?;
    headers.set("Cross-Origin-Resource-Policy", "same-origin")?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    headers.set("Content-Security-Policy", "frame-ancestors 'self'")?;
    Ok(res.with_headers(headers))
}
