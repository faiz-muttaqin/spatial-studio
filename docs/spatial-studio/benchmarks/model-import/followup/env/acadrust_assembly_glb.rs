//! Verifies acadrust's per-entity assembly API (not exercised by its dwg2glb CLI example):
//! export_document_by_entity + assemble_glb. One GLB per top-level entity, placed under one
//! root AssemblyNode, named after each entity's handle.
//!   cargo run --release --example assembly_glb -- <input.dwg|.dxf> <output.glb>
use acadrust::io::export::gltf::{assemble_glb, export_document_by_entity, AssemblyNode, GlbOptions};
use acadrust::{DwgReader, DxfReader};
use std::path::Path;

fn main() {
    let mut args = std::env::args().skip(1);
    let input = args.next().expect("input path");
    let output = args.next().expect("output path");
    let is_dxf = Path::new(&input).extension().is_some_and(|e| e.eq_ignore_ascii_case("dxf"));
    let doc = if is_dxf {
        DxfReader::from_file(&input).and_then(|r| r.read())
    } else {
        DwgReader::from_file(&input).and_then(|mut r| r.read())
    }
    .expect("read drawing");

    let parts = export_document_by_entity(&doc, &GlbOptions::default());
    eprintln!("top-level entities with faces: {}", parts.len());
    let mut root = AssemblyNode { name: "root".into(), ..Default::default() };
    for (handle, export) in &parts {
        eprintln!(
            "  entity {:?}: {} triangles, {} materials",
            handle,
            export.report.triangle_count,
            export.report.materials.len()
        );
        root.children.push(AssemblyNode {
            name: format!("entity_{:X}", handle.value()),
            glb: Some(export.glb.clone()),
            ..Default::default()
        });
    }
    let assembled = assemble_glb(&root).expect("assemble");
    std::fs::write(&output, &assembled).expect("write output");
    eprintln!("wrote {} bytes to {}", assembled.len(), output);
}
