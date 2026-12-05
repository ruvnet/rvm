use std::{error::Error, fs};
use wasmi::{Engine, Linker, Module, Store};
use wasmi_wasi::{WasiCtxBuilder, add_to_linker};

fn main() -> Result<(), Box<dyn Error>> {
    // The module is a sibling of this root-installed executable. Its only
    // inherited handles are the MCP input, output and diagnostic streams.
    let exe = std::env::current_exe()?;
    let path = exe.with_file_name("fixture.wasm");
    let engine = Engine::default();
    let module = Module::new(&engine, &fs::read(path)?[..])?;
    let context = WasiCtxBuilder::new().inherit_stdio().build();
    let mut store = Store::new(&engine, context);
    let mut linker = Linker::new(&engine);
    add_to_linker(&mut linker, |ctx| ctx)?;
    let instance = linker.instantiate_and_start(&mut store, &module)?;
    let start = instance.get_typed_func::<(), ()>(&store, "_start")?;
    match start.call(&mut store, ()) {
        Ok(()) => Ok(()),
        Err(e) if e.i32_exit_status() == Some(0) => Ok(()),
        Err(e) => Err(e.into()),
    }
}
