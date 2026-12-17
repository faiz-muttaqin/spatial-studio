//! Writes a DXF drawing as a DWG of the same version with acadrust's own writer. It made
//! `fixtures/box-and-mesh.dwg` from `fixtures/box-and-mesh.dxf`; the import worker never runs it.
//!
//!   cargo run --release --locked --example dxf-to-dwg -- <input.dxf> <output.dwg>

use acadrust::{DwgWriter, DxfReader};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let (Some(input), Some(output)) = (args.next(), args.next()) else {
        return Err("usage: dxf-to-dwg <input.dxf> <output.dwg>".into());
    };
    let document = DxfReader::from_file(&input)?.read()?;
    DwgWriter::write_to_file(&output, &document)?;
    Ok(())
}
