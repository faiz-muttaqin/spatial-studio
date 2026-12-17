//! Converts one DWG or DXF drawing to one GLB for the model import worker (converter contract
//! v1.0, route `acadrust`). The worker's adapter
//! (`packages/mcp/src/imports/worker/slot/acadrust/adapter.ts`) verifies the request and the input,
//! runs this program once with a fixed argument vector, and writes `result.json` from what it
//! prints.
//!
//! ```text
//! acadrust-import --input <drawing> --output <model.glb> --format dxf|dwg
//!                 --linear-deflection-mm <mm> [--units mm|cm|m|in|ft]
//!                 --maxBytes <n> --maxTriangles <n> ... (every key of the contract's OutputBudget)
//! ```
//!
//! It reads the one input path it is given and writes the one output path, through a temporary
//! name beside it, and nothing else. It writes one node per top-level model-space entity that has
//! faces (`export_document_parts` and `assemble_glb`), at the requested chord tolerance. Every
//! ceiling is checked on the assembled GLB before it is written: a drawing over one is refused,
//! never coarsened, and no file is left.
//!
//! It prints one JSON object on stdout and exits 0 for every outcome it can describe, failures
//! included; exit 2 is a malformed command line. A panic inside acadrust is caught and described.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Write};
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;

use acadrust::entities::EntityType;
use acadrust::io::export::gltf::{
    assemble_glb, export_document_parts, insunits_metres, AssemblyNode, GlbOptions,
};
use acadrust::types::Handle;
use acadrust::{CadDocument, DwgReader, DxfError, DxfReader};
use serde_json::{json, Map, Value};

/// The acadrust revision `Cargo.lock` pins, for the report.
const ACADRUST: &str = "0.6.9 (a250a04e55413ada173b854286eb86e6812d3a50)";

/// The contract's output budget keys (§5.2), in its order.
const BUDGET_KEYS: [&str; 11] = [
    "maxBytes",
    "maxTriangles",
    "maxNodes",
    "maxPrimitives",
    "maxMaterials",
    "maxImageSidePx",
    "maxTotalImagePixels",
    "maxDecodedTextureBytes",
    "maxDecodedAccessorBytes",
    "maxAnimationChannels",
    "maxLoaderArrayBytes",
];

/// The longest message kept from acadrust or a panic.
const MAX_DETAIL_CHARS: usize = 1000;

// ---------------------------------------------------------------- the command line

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Dxf,
    Dwg,
}

struct Args {
    input: PathBuf,
    output: PathBuf,
    format: Format,
    linear_deflection_mm: f64,
    /// `$INSUNITS` code stated by a person, never inferred.
    units: Option<i16>,
    budget: BTreeMap<&'static str, u64>,
}

fn parse_args(raw: Vec<String>) -> Result<Args, String> {
    let mut values: HashMap<String, String> = HashMap::new();
    let mut i = 0;
    while i < raw.len() {
        let flag = &raw[i];
        let value = raw.get(i + 1).ok_or_else(|| format!("{flag} needs a value"))?;
        let name = flag.strip_prefix("--").ok_or_else(|| format!("unexpected argument {flag}"))?;
        if values.insert(name.to_string(), value.clone()).is_some() {
            return Err(format!("{flag} is given twice"));
        }
        i += 2;
    }
    let mut take = |name: &str| values.remove(name);
    let required = |v: Option<String>, name: &str| v.ok_or_else(|| format!("--{name} is required"));
    let input = PathBuf::from(required(take("input"), "input")?);
    let output = PathBuf::from(required(take("output"), "output")?);
    let format = match required(take("format"), "format")?.as_str() {
        "dxf" => Format::Dxf,
        "dwg" => Format::Dwg,
        other => return Err(format!("--format {other} is not dxf or dwg")),
    };
    let linear_deflection_mm: f64 = required(take("linear-deflection-mm"), "linear-deflection-mm")?
        .parse()
        .map_err(|error| format!("--linear-deflection-mm: {error}"))?;
    if !(linear_deflection_mm.is_finite() && linear_deflection_mm > 0.0) {
        return Err("--linear-deflection-mm must be a positive number".to_string());
    }
    let units = match take("units").as_deref() {
        None => None,
        Some("mm") => Some(4),
        Some("cm") => Some(5),
        Some("m") => Some(6),
        Some("in") => Some(1),
        Some("ft") => Some(2),
        Some(other) => return Err(format!("--units {other} is not mm, cm, m, in or ft")),
    };
    let mut budget = BTreeMap::new();
    for key in BUDGET_KEYS {
        let n: u64 = required(take(key), key)?
            .parse()
            .map_err(|error| format!("--{key}: {error}"))?;
        if n == 0 {
            return Err(format!("--{key} must be positive"));
        }
        budget.insert(key, n);
    }
    if let Some(name) = values.keys().min() {
        return Err(format!("unknown argument --{name}"));
    }
    Ok(Args {
        input,
        output,
        format,
        linear_deflection_mm,
        units,
        budget,
    })
}

// ---------------------------------------------------------------- outcome

fn bounded(text: &str) -> String {
    if text.chars().count() <= MAX_DETAIL_CHARS {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(MAX_DETAIL_CHARS).collect();
    cut.push_str(" [cut]");
    cut
}

fn failed(outcome: &str, detail: &str, facts: Map<String, Value>) -> Value {
    let mut object = facts;
    object.insert("outcome".to_string(), json!(outcome));
    object.insert("detail".to_string(), json!(bounded(detail)));
    Value::Object(object)
}

fn main() {
    let args = match parse_args(std::env::args().skip(1).collect()) {
        Ok(args) => args,
        Err(problem) => {
            eprintln!("acadrust-import: {problem}");
            std::process::exit(2);
        }
    };
    let outcome = panic::catch_unwind(AssertUnwindSafe(|| convert(&args))).unwrap_or_else(|payload| {
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "a panic without a message".to_string());
        // Whatever was written is not a finished output.
        let _removed = fs::remove_file(partial_path(&args));
        failed("panicked", &message, Map::new())
    });
    let mut stdout = std::io::stdout().lock();
    if writeln!(stdout, "{outcome}").and_then(|()| stdout.flush()).is_err() {
        std::process::exit(1);
    }
}

fn partial_path(args: &Args) -> PathBuf {
    let mut name = args.output.clone().into_os_string();
    name.push(".partial");
    PathBuf::from(name)
}

// ---------------------------------------------------------------- conversion

fn convert(args: &Args) -> Value {
    let mut facts = Map::new();
    facts.insert("tool".to_string(), json!({ "acadrust": ACADRUST, "cli": env!("CARGO_PKG_VERSION") }));

    let read = match args.format {
        Format::Dxf => DxfReader::from_file(&args.input).and_then(|reader| reader.read_with_stats()),
        Format::Dwg => DwgReader::from_file(&args.input).and_then(|mut reader| reader.read_with_stats()),
    };
    let read = match read {
        Ok(read) => read,
        Err(DxfError::UnsupportedVersion(version)) => {
            return failed("unsupported_version", &format!("acadrust does not read this version: {version}"), facts)
        }
        Err(error) => return failed("read_failed", &error.to_string(), facts),
    };
    let doc = &read.document;
    facts.insert(
        "drawing".to_string(),
        json!({
            "version": format!("{:?}", doc.version),
            "recoveredErrors": read.stats.recovered_errors,
            "skippedSourceRecords": read.stats.skipped_source_records,
        }),
    );

    // Units: a person's statement, else the header, else millimetres, as acadrust assumes.
    let code = args.units.unwrap_or(doc.header.insertion_units);
    let (metres_per_unit, unit, evidence) = match insunits_metres(code) {
        Some((m, name)) if args.units.is_some() => (m, name, "override"),
        Some((m, name)) => (m, name, "file-header"),
        None => (0.001, "millimeters", "assumed"),
    };
    let chord_tolerance = args.linear_deflection_mm / 1000.0 / metres_per_unit;
    let base = doc.header.model_space_insertion_base;
    facts.insert(
        "units".to_string(),
        json!({
            "insunits": code,
            "name": unit,
            "metresPerUnit": metres_per_unit,
            "evidence": evidence,
            "basePoint": [base.x, base.y, base.z],
        }),
    );
    facts.insert(
        "tessellation".to_string(),
        json!({ "linearDeflectionMm": args.linear_deflection_mm, "chordToleranceDrawingUnits": chord_tolerance }),
    );

    let options = GlbOptions {
        chord_tolerance: Some(chord_tolerance),
        unit_override: args.units,
        ..GlbOptions::default()
    };
    let export = export_document_parts(doc, &options);

    // Coverage: every model-space entity, by what became of it (contract §6.1 and §7.1).
    let in_output: HashSet<Handle> = export.parts.iter().map(|(handle, _)| *handle).collect();
    let stood_in: HashSet<Handle> = export
        .skipped
        .iter()
        .map(|s| s.source.selection_handle())
        .chain(export.fallbacks.iter().map(|f| f.source.selection_handle()))
        .collect();
    let mut dropped: BTreeMap<(String, String), (usize, usize)> = BTreeMap::new();
    let all_dropped = export
        .dropped
        .iter()
        .chain(export.parts.iter().flat_map(|(_, part)| part.report.dropped.iter()));
    for d in all_dropped {
        let entry = dropped.entry((d.kind.clone(), d.reason.clone())).or_insert((0, 0));
        entry.0 += d.fills;
        entry.1 += d.triangles;
    }
    let dropped_kinds: HashSet<&str> = dropped.keys().map(|(kind, _)| kind.as_str()).collect();
    let mut coverage: BTreeMap<(String, &'static str), usize> = BTreeMap::new();
    let mut classifier = Classifier { doc, known: HashMap::new() };
    for entity in doc.model_space_entities() {
        let handle = entity.common().handle;
        let (kind, accounting) = if in_output.contains(&handle) {
            (kind_of(entity).to_string(), "in-output")
        } else if stood_in.contains(&handle) {
            (kind_of(entity).to_string(), "reported-dropped")
        } else {
            classifier.not_written(entity, &dropped_kinds)
        };
        *coverage.entry((kind, accounting)).or_insert(0) += 1;
    }
    let paper_space: Vec<&EntityType> = doc
        .block_records
        .iter()
        .filter(|record| record.is_paper_space())
        .flat_map(|record| doc.entities_in_block(&record.name))
        .collect();
    for entity in paper_space {
        // The export reads model space only; a sheet's surfaces are named, its annotation is not 3D.
        let accounting = if SURFACE_KINDS.contains(&kind_of(entity)) {
            "reported-dropped"
        } else {
            "expected-non-visual"
        };
        *coverage.entry((format!("paper space {}", kind_of(entity)), accounting)).or_insert(0) += 1;
    }
    facts.insert(
        "coverage".to_string(),
        Value::Array(
            coverage
                .iter()
                .map(|((kind, accounting), count)| json!({ "kind": kind, "count": count, "accounting": accounting }))
                .collect(),
        ),
    );
    facts.insert(
        "dropped".to_string(),
        Value::Array(
            dropped
                .iter()
                .map(|((kind, reason), (fills, triangles))| {
                    json!({ "kind": kind, "reason": reason, "fills": fills, "triangles": triangles })
                })
                .collect(),
        ),
    );
    let mut skipped: BTreeMap<(String, String), usize> = BTreeMap::new();
    for s in &export.skipped {
        *skipped.entry((s.kind.clone(), s.reason.clone())).or_insert(0) += 1;
    }
    for f in &export.fallbacks {
        *skipped
            .entry((f.kind.clone(), "drawn as an extents stand-in, which has no faces".to_string()))
            .or_insert(0) += 1;
    }
    facts.insert(
        "skipped".to_string(),
        Value::Array(
            skipped
                .iter()
                .map(|((kind, reason), count)| json!({ "kind": kind, "reason": reason, "count": count }))
                .collect(),
        ),
    );
    facts.insert(
        "xrefs".to_string(),
        Value::Array(
            doc.block_records
                .iter()
                .filter(|record| record.flags.is_xref || record.flags.is_xref_overlay)
                .map(|record| json!({ "block": bounded(&record.name), "path": bounded(&record.xref_path) }))
                .collect(),
        ),
    );
    let degenerate: usize = export.parts.iter().map(|(_, part)| part.report.degenerate_triangles).sum();
    facts.insert("degenerateTriangles".to_string(), json!(degenerate));
    facts.insert("parts".to_string(), json!(export.parts.len()));

    if export.parts.is_empty() {
        return failed(
            "no_geometry",
            "the drawing has no 3D faces this route writes (solids, regions, bodies, surfaces, meshes and 3D faces in model space)",
            facts,
        );
    }

    let mut root = AssemblyNode {
        name: "drawing".to_string(),
        ..AssemblyNode::default()
    };
    for (handle, part) in &export.parts {
        let kind = doc.get_entity(*handle).map_or("Entity", kind_of);
        root.children.push(AssemblyNode {
            name: format!("{kind} {:X}", handle.value()),
            glb: Some(part.glb.clone()),
            ..AssemblyNode::default()
        });
    }
    let glb = match assemble_glb(&root) {
        Ok(glb) => glb,
        Err(error) => return failed("assembly_failed", &error.to_string(), facts),
    };
    let measured = match measure(&glb) {
        Ok(measured) => measured,
        Err(problem) => return failed("output_invalid", &problem, facts),
    };
    let exceeded: Vec<Value> = BUDGET_KEYS
        .into_iter()
        .filter(|key| measured[key] > args.budget[key])
        .map(|key| json!({ "dimension": key, "measured": measured[&key], "allowed": args.budget[&key] }))
        .collect();
    facts.insert("measured".to_string(), json!(measured));
    if !exceeded.is_empty() {
        facts.insert("exceeded".to_string(), Value::Array(exceeded));
        return failed(
            "budget_exceeded",
            "the GLB at this tessellation is over a ceiling; it was not written",
            facts,
        );
    }

    let partial = partial_path(args);
    let written = fs::write(&partial, &glb).and_then(|()| fs::rename(&partial, &args.output));
    if let Err(error) = written {
        let _removed = fs::remove_file(&partial);
        let kind = if error.kind() == ErrorKind::StorageFull { "storage_full" } else { "other" };
        facts.insert("writeError".to_string(), json!(kind));
        return failed("write_failed", &error.to_string(), facts);
    }
    let mut object = facts;
    object.insert("outcome".to_string(), json!("converted"));
    Value::Object(object)
}

// ---------------------------------------------------------------- what became of an entity

/// Kinds the GLB writer writes as faces: ACIS solids, regions, bodies and surfaces, meshes, and 3D
/// faces (acadrust's `SOLID_KINDS`, `MESH_KINDS` and `FACE_KIND`).
const SURFACE_KINDS: &[&str] = &[
    "Solid3D", "Region", "Body", "Surface", "Mesh", "PolyfaceMesh", "PolygonMesh", "Face3D",
];
/// Kinds whose pictures are flat, unlit fills, which the writer drops and counts.
const FLAT_FILL_KINDS: &[&str] = &["Hatch", "Solid", "Wipeout", "RasterImage", "Underlay", "Ole2Frame", "Table"];
/// Kinds that are drawn as strokes, text or nothing: no surface to write.
const NON_SURFACE_KINDS: &[&str] = &[
    "Point", "Line", "Circle", "Arc", "Ellipse", "Polyline", "Polyline2D", "Polyline3D",
    "LwPolyline", "Text", "MText", "Spline", "Helix", "Dimension", "Ray", "XLine", "Viewport",
    "AttributeDefinition", "AttributeEntity", "Leader", "MultiLeader", "MLine", "Tolerance",
    "Shape", "Light", "Camera", "SectionSymbol", "ViewBorder",
];
/// Inserts nested deeper than this are not looked into; their insert counts as unaccounted.
const MAX_BLOCK_DEPTH: usize = 16;

struct Classifier<'a> {
    doc: &'a CadDocument,
    /// Each block's answer, so a block shared by many inserts is read once.
    known: HashMap<String, Option<bool>>,
}

impl Classifier<'_> {
    /// The coverage kind and accounting of a model-space entity that wrote no faces.
    fn not_written(&mut self, entity: &EntityType, dropped_kinds: &HashSet<&str>) -> (String, &'static str) {
        let kind = kind_of(entity);
        if let EntityType::Insert(insert) = entity {
            let xref = self
                .doc
                .block_records
                .get(&insert.block_name)
                .is_some_and(|record| record.flags.is_xref || record.flags.is_xref_overlay);
            if xref {
                return ("Insert (external reference)".to_string(), "unaccounted");
            }
            return match self.block_surfaces(&insert.block_name, 0) {
                Some(false) => (kind.to_string(), "expected-non-visual"),
                _ => (kind.to_string(), "unaccounted"),
            };
        }
        let accounting = if SURFACE_KINDS.contains(&kind) {
            if dropped_kinds.contains(kind) {
                "reported-dropped"
            } else {
                "unaccounted"
            }
        } else if FLAT_FILL_KINDS.contains(&kind) {
            if dropped_kinds.contains(kind) {
                "reported-dropped"
            } else {
                "expected-non-visual"
            }
        } else if NON_SURFACE_KINDS.contains(&kind) {
            "expected-non-visual"
        } else {
            "unaccounted"
        };
        (kind.to_string(), accounting)
    }

    /// Whether a block holds, directly or through its own inserts, anything that could carry a
    /// surface. `None` when that cannot be told: nested too deep, a block that contains itself, or a
    /// kind this ledger does not know. Each block is read once, so shared nesting stays linear.
    fn block_surfaces(&mut self, name: &str, depth: usize) -> Option<bool> {
        if let Some(answer) = self.known.get(name) {
            return *answer;
        }
        if depth > MAX_BLOCK_DEPTH {
            return None;
        }
        // Until it is answered, a block reached again through itself is unknown.
        self.known.insert(name.to_string(), None);
        let mut answer = Some(false);
        let doc = self.doc;
        for entity in doc.entities_in_block(name) {
            let kind = kind_of(entity);
            let part = if let EntityType::Insert(insert) = entity {
                self.block_surfaces(&insert.block_name, depth + 1)
            } else if SURFACE_KINDS.contains(&kind) {
                Some(true)
            } else if FLAT_FILL_KINDS.contains(&kind) || NON_SURFACE_KINDS.contains(&kind) {
                Some(false)
            } else {
                None
            };
            answer = match (answer, part) {
                (Some(a), Some(b)) => Some(a || b),
                _ => None,
            };
            if answer.is_none() {
                break;
            }
        }
        self.known.insert(name.to_string(), answer);
        answer
    }
}

/// acadrust's own name for an entity kind (its `render::entity_kind`, which is not public).
fn kind_of(entity: &EntityType) -> &'static str {
    match entity {
        EntityType::Point(_) => "Point",
        EntityType::Line(_) => "Line",
        EntityType::Circle(_) => "Circle",
        EntityType::Arc(_) => "Arc",
        EntityType::Ellipse(_) => "Ellipse",
        EntityType::Polyline(_) => "Polyline",
        EntityType::Polyline2D(_) => "Polyline2D",
        EntityType::Polyline3D(_) => "Polyline3D",
        EntityType::LwPolyline(_) => "LwPolyline",
        EntityType::Text(_) => "Text",
        EntityType::MText(_) => "MText",
        EntityType::Spline(_) => "Spline",
        EntityType::Helix(_) => "Helix",
        EntityType::Dimension(_) => "Dimension",
        EntityType::Hatch(_) => "Hatch",
        EntityType::Solid(_) => "Solid",
        EntityType::Face3D(_) => "Face3D",
        EntityType::Insert(_) => "Insert",
        EntityType::Ray(_) => "Ray",
        EntityType::XLine(_) => "XLine",
        EntityType::Viewport(_) => "Viewport",
        EntityType::AttributeDefinition(_) => "AttributeDefinition",
        EntityType::AttributeEntity(_) => "AttributeEntity",
        EntityType::Leader(_) => "Leader",
        EntityType::MultiLeader(_) => "MultiLeader",
        EntityType::MLine(_) => "MLine",
        EntityType::Mesh(_) => "Mesh",
        EntityType::RasterImage(_) => "RasterImage",
        EntityType::Solid3D(_) => "Solid3D",
        EntityType::Region(_) => "Region",
        EntityType::Body(_) => "Body",
        EntityType::Surface(_) => "Surface",
        EntityType::Table(_) => "Table",
        EntityType::Tolerance(_) => "Tolerance",
        EntityType::PolyfaceMesh(_) => "PolyfaceMesh",
        EntityType::Wipeout(_) => "Wipeout",
        EntityType::Shape(_) => "Shape",
        EntityType::Underlay(_) => "Underlay",
        EntityType::Ole2Frame(_) => "Ole2Frame",
        EntityType::PolygonMesh(_) => "PolygonMesh",
        EntityType::Light(_) => "Light",
        EntityType::SectionSymbol(_) => "SectionSymbol",
        EntityType::ViewBorder(_) => "ViewBorder",
        // Proxies, custom objects, point clouds and what acadrust does not decode: unaccounted.
        _ => "Other",
    }
}

// ---------------------------------------------------------------- measuring the GLB

/// The contract's figures for a GLB (§5.2.1), as core's admission check counts them: primitives
/// and triangles per node that uses a mesh, scenes and cameras as nodes, every accessor a mesh
/// primitive uses at its stored width, and for the loader the BIN chunk and each bufferView those
/// accessors use, whole and once.
fn measure(glb: &[u8]) -> Result<BTreeMap<&'static str, u64>, String> {
    let word = |at: usize| -> Result<u32, String> {
        glb.get(at..at + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .ok_or_else(|| "the GLB is shorter than its header".to_string())
    };
    if word(0)? != 0x4654_6C67 || word(4)? != 2 || word(8)? as usize != glb.len() {
        return Err("the GLB header is not glTF 2.0 of its own length".to_string());
    }
    let json_length = word(12)? as usize;
    let json_bytes = glb.get(20..20 + json_length).ok_or("the JSON chunk overruns the file")?;
    let model: Value = serde_json::from_slice(json_bytes).map_err(|e| format!("the JSON chunk: {e}"))?;
    let bin_at = 20 + json_length;
    let bin_length = if bin_at < glb.len() { u64::from(word(bin_at)?) } else { 0 };

    let list = |key: &str| model.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let number = |value: &Value, key: &str| value.get(key).and_then(Value::as_u64);
    let (nodes, meshes, accessors, views) = (list("nodes"), list("meshes"), list("accessors"), list("bufferViews"));
    for absent in ["images", "animations", "skins", "cameras"] {
        if !list(absent).is_empty() {
            return Err(format!("the GLB has {absent}, which this route never writes"));
        }
    }

    let mut used = HashSet::new();
    let mut mesh_triangles = vec![0u64; meshes.len()];
    for (m, mesh) in meshes.iter().enumerate() {
        for primitive in mesh.get("primitives").and_then(Value::as_array).into_iter().flatten() {
            let attributes = primitive.get("attributes").and_then(Value::as_object);
            for id in attributes.into_iter().flat_map(|a| a.values()).filter_map(Value::as_u64) {
                used.insert(id);
            }
            if let Some(id) = number(primitive, "indices") {
                used.insert(id);
            }
            let counted = number(primitive, "indices")
                .or_else(|| attributes.and_then(|a| a.get("POSITION")).and_then(Value::as_u64));
            let vertices = counted
                .and_then(|id| accessors.get(id as usize))
                .and_then(|a| number(a, "count"))
                .unwrap_or(0);
            mesh_triangles[m] += match number(primitive, "mode").unwrap_or(4) {
                4 => vertices / 3,
                5 | 6 => vertices.saturating_sub(2),
                _ => 0,
            };
        }
    }
    let (mut primitives, mut triangles) = (0u64, 0u64);
    for node in &nodes {
        if let Some(mesh) = number(node, "mesh").and_then(|m| meshes.get(m as usize).map(|mesh| (m, mesh))) {
            primitives += mesh.1.get("primitives").and_then(Value::as_array).map_or(0, |p| p.len() as u64);
            triangles += mesh_triangles[mesh.0 as usize];
        }
    }
    let mut decoded = 0u64;
    let mut used_views = HashSet::new();
    for id in &used {
        let accessor = accessors.get(*id as usize).ok_or_else(|| format!("accessor {id} does not exist"))?;
        let components = match accessor.get("type").and_then(Value::as_str) {
            Some("SCALAR") => 1,
            Some("VEC2") => 2,
            Some("VEC3") => 3,
            Some("VEC4") | Some("MAT2") => 4,
            Some("MAT3") => 9,
            Some("MAT4") => 16,
            _ => return Err(format!("accessor {id} has no known type")),
        };
        let width = match number(accessor, "componentType") {
            Some(5120 | 5121) => 1,
            Some(5122 | 5123) => 2,
            Some(5125 | 5126) => 4,
            _ => return Err(format!("accessor {id} has no known component type")),
        };
        decoded += number(accessor, "count").unwrap_or(0) * components * width;
        if let Some(view) = number(accessor, "bufferView") {
            used_views.insert(view);
        }
    }
    let view_bytes: u64 = used_views
        .iter()
        .filter_map(|v| views.get(*v as usize))
        .filter_map(|v| number(v, "byteLength"))
        .sum();
    let measured = [
        ("maxBytes", glb.len() as u64),
        ("maxTriangles", triangles),
        ("maxNodes", (nodes.len() + list("scenes").len()) as u64),
        ("maxPrimitives", primitives),
        ("maxMaterials", list("materials").len() as u64),
        ("maxImageSidePx", 0),
        ("maxTotalImagePixels", 0),
        ("maxDecodedTextureBytes", 0),
        ("maxDecodedAccessorBytes", decoded),
        ("maxAnimationChannels", 0),
        ("maxLoaderArrayBytes", decoded + bin_length + view_bytes),
    ];
    Ok(measured.into_iter().collect())
}
