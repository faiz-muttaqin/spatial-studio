//! Reads one DWG or DXF drawing and prints, as compact JSON on stdout and in metres, what an agent
//! needs to model a building from its 2D plan: first a summary (units, extents, layers by entity
//! kind, blocks, layouts), then the entities of the layers it picks. See README.md.
//!
//! ```text
//! acadrust-extract <drawing> --summary [--layout <name>] [--units mm|cm|m|in|ft] [--max-bytes <n>]
//! acadrust-extract <drawing> --layers <A,B> [--bbox <x0,y0,x1,y1>] [--explode] [--layout <name>]
//!                  [--units mm|cm|m|in|ft] [--max-bytes <n>]
//! ```
//!
//! It reads the one path it is given, writes only to stdout and stderr, and opens no connection.
//! The same drawing and arguments print the same bytes. The worker image does not contain it.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::f64::consts::PI;
use std::fs::File;
use std::io::{Read, Write};
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;
use std::process::ExitCode;

use acadrust::entities::mtext_format::{parse_mtext, parse_plain_text};
use acadrust::entities::{AttributeEntity, Dimension, EntityType, Insert};
use acadrust::io::export::gltf::insunits_metres;
use acadrust::objects::ObjectType;
use acadrust::types::transform::Transform;
use acadrust::{CadDocument, DwgReader, DxfError, DxfReader, Vector3};
use serde_json::{json, Map, Value};

/// The acadrust revision `Cargo.lock` pins, for the output's `tool`.
const ACADRUST: &str = "0.6.9 (a250a04e55413ada173b854286eb86e6812d3a50)";
/// The output's own format; it changes when a field changes meaning or goes away.
const FORMAT: u32 = 1;
const DEFAULT_MAX_BYTES: usize = 16 * 1024 * 1024;
/// Inserts nested deeper than this are neither measured nor exploded.
const MAX_BLOCK_DEPTH: usize = 16;

const USAGE: &str = "usage:
  acadrust-extract <drawing> --summary [--layout <name>] [--units mm|cm|m|in|ft] [--max-bytes <n>]
  acadrust-extract <drawing> --layers <A,B> [--bbox <x0,y0,x1,y1>] [--explode] [--layout <name>]
                   [--units mm|cm|m|in|ft] [--max-bytes <n>]
Prints compact JSON on stdout, lengths in metres. Run --summary first, then extract the layers it
lists. Exit status: 0 printed, 2 command line, 3 over --max-bytes, 4 unreadable drawing, 5 no such
layer or layout.";

// ---------------------------------------------------------------- the command line

struct Args {
    drawing: PathBuf,
    /// `None` is the summary.
    layers: Option<Vec<String>>,
    /// Metres, in the drawing's frame: x0, y0, x1, y1.
    bbox: Option<[f64; 4]>,
    explode: bool,
    layout: Option<String>,
    /// `$INSUNITS` code a person stated, never inferred.
    units: Option<i16>,
    max_bytes: usize,
}

/// Why nothing was printed, with the exit status that says so.
struct Stop {
    status: u8,
    message: String,
}

fn stop(status: u8, message: impl Into<String>) -> Stop {
    Stop { status, message: message.into() }
}

fn parse_args(raw: Vec<String>) -> Result<Option<Args>, String> {
    let mut drawing = None;
    let mut summary = false;
    let mut explode = false;
    let mut values: HashMap<String, String> = HashMap::new();
    let mut i = 0;
    while i < raw.len() {
        let arg = raw[i].as_str();
        match arg {
            "--help" | "-h" => return Ok(None),
            "--summary" => summary = true,
            "--explode" => explode = true,
            "--layers" | "--bbox" | "--layout" | "--units" | "--max-bytes" => {
                let value = raw.get(i + 1).ok_or_else(|| format!("{arg} needs a value"))?;
                if values.insert(arg[2..].to_string(), value.clone()).is_some() {
                    return Err(format!("{arg} is given twice"));
                }
                i += 1;
            }
            _ if arg.starts_with("--") => return Err(format!("unknown argument {arg}")),
            _ if drawing.is_none() => drawing = Some(PathBuf::from(arg)),
            _ => return Err(format!("one drawing at a time: {arg} is a second path")),
        }
        i += 1;
    }
    let drawing = drawing.ok_or("name the drawing to read")?;
    let layers = values.remove("layers").map(|list| {
        list.split(',').map(str::trim).filter(|name| !name.is_empty()).map(String::from).collect::<Vec<_>>()
    });
    if layers.as_ref().is_some_and(Vec::is_empty) {
        return Err("--layers names no layer".to_string());
    }
    let bbox = match values.remove("bbox") {
        None => None,
        Some(text) => {
            let numbers: Vec<f64> = text
                .split(',')
                .map(|n| n.trim().parse::<f64>())
                .collect::<Result<_, _>>()
                .map_err(|_| format!("--bbox {text} is not four numbers x0,y0,x1,y1"))?;
            match numbers[..] {
                [x0, y0, x1, y1] if [x0, y0, x1, y1].iter().all(|n| n.is_finite()) && x0 < x1 && y0 < y1 => {
                    Some([x0, y0, x1, y1])
                }
                _ => return Err(format!("--bbox {text} is not x0,y0,x1,y1 with x0 < x1 and y0 < y1")),
            }
        }
    };
    if summary && (layers.is_some() || bbox.is_some() || explode) {
        return Err("--summary takes no --layers, --bbox or --explode".to_string());
    }
    if !summary && layers.is_none() && bbox.is_none() {
        return Err("give --summary, or --layers (and --bbox) to extract".to_string());
    }
    let units = match values.remove("units").as_deref() {
        None => None,
        Some("mm") => Some(4),
        Some("cm") => Some(5),
        Some("m") => Some(6),
        Some("in") => Some(1),
        Some("ft") => Some(2),
        Some(other) => return Err(format!("--units {other} is not mm, cm, m, in or ft")),
    };
    let max_bytes = match values.remove("max-bytes") {
        None => DEFAULT_MAX_BYTES,
        Some(text) => match text.parse::<usize>() {
            Ok(n) if n > 0 => n,
            _ => return Err(format!("--max-bytes {text} is not a positive whole number")),
        },
    };
    Ok(Some(Args {
        drawing,
        layers: if summary { None } else { Some(layers.unwrap_or_default()) },
        bbox,
        explode,
        layout: values.remove("layout"),
        units,
        max_bytes,
    }))
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1).collect()) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(problem) => {
            eprintln!("acadrust-extract: {problem}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    // A panic inside acadrust is reported once, as a sentence, not as a backtrace.
    panic::set_hook(Box::new(|_| {}));
    let printed = panic::catch_unwind(AssertUnwindSafe(|| run(&args))).unwrap_or_else(|payload| {
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "a panic without a message".to_string());
        Err(stop(1, format!("acadrust panicked reading the drawing: {message}")))
    });
    match printed {
        Ok(text) => {
            let mut stdout = std::io::stdout().lock();
            if writeln!(stdout, "{text}").and_then(|()| stdout.flush()).is_err() {
                return ExitCode::from(1);
            }
            ExitCode::SUCCESS
        }
        Err(Stop { status, message }) => {
            eprintln!("acadrust-extract: {message}");
            ExitCode::from(status)
        }
    }
}

// ---------------------------------------------------------------- reading

struct Units {
    code: i16,
    name: &'static str,
    metres_per_unit: f64,
    evidence: &'static str,
}

fn read(path: &PathBuf) -> Result<(CadDocument, Map<String, Value>), Stop> {
    let mut head = [0u8; 6];
    let mut file = File::open(path).map_err(|error| stop(4, format!("cannot open the drawing: {error}")))?;
    let got = file.read(&mut head).map_err(|error| stop(4, format!("cannot read the drawing: {error}")))?;
    drop(file);
    // A DWG starts with its version, AC1009 to AC1032; anything else is read as DXF, text or binary.
    let dwg = got >= 3 && head.starts_with(b"AC") && head[2].is_ascii_digit();
    let read = if dwg {
        DwgReader::from_file(path).and_then(|mut reader| reader.read_with_stats())
    } else {
        DxfReader::from_file(path).and_then(|reader| reader.read_with_stats())
    };
    let read = match read {
        Ok(read) => read,
        Err(DxfError::UnsupportedVersion(version)) => {
            return Err(stop(4, format!("acadrust does not read this version: {version}")))
        }
        Err(error) => return Err(stop(4, format!("the drawing could not be read: {error}"))),
    };
    let mut facts = Map::new();
    facts.insert(
        "drawing".to_string(),
        json!({
            "format": if dwg { "dwg" } else { "dxf" },
            "version": format!("{:?}", read.document.version),
            "recoveredErrors": read.stats.recovered_errors,
            "skippedSourceRecords": read.stats.skipped_source_records,
        }),
    );
    Ok((read.document, facts))
}

fn units(doc: &CadDocument, stated: Option<i16>) -> Units {
    // A person's statement, else the header, else millimetres, as acadrust-import assumes.
    let code = stated.unwrap_or(doc.header.insertion_units);
    match insunits_metres(code) {
        Some((metres_per_unit, name)) => Units {
            code,
            name,
            metres_per_unit,
            evidence: if stated.is_some() { "override" } else { "file-header" },
        },
        None => Units { code, name: "millimeters", metres_per_unit: 0.001, evidence: "assumed" },
    }
}

/// The block record a space draws from: model space, or the one layout named (case ignored).
fn space_record(doc: &CadDocument, layout: Option<&str>) -> Result<(String, String), Stop> {
    let Some(wanted) = layout else {
        return Ok(("Model".to_string(), "*Model_Space".to_string()));
    };
    if wanted.eq_ignore_ascii_case("Model") {
        return Ok(("Model".to_string(), "*Model_Space".to_string()));
    }
    layouts(doc)
        .into_iter()
        .find(|layout| layout.name.eq_ignore_ascii_case(wanted))
        .map(|layout| (layout.name, layout.record))
        .ok_or_else(|| stop(5, format!("no layout named \"{wanted}\"; --summary lists the layouts")))
}

struct LayoutInfo {
    name: String,
    tab: i16,
    record: String,
}

/// The drawing's layouts in tab order, each with the block record it draws from.
fn layouts(doc: &CadDocument) -> Vec<LayoutInfo> {
    let mut found: Vec<LayoutInfo> = doc
        .objects
        .values()
        .filter_map(|object| match object {
            ObjectType::Layout(layout) => doc
                .block_records
                .iter()
                .find(|record| record.handle == layout.block_record)
                .map(|record| LayoutInfo {
                    name: layout.name.clone(),
                    tab: layout.tab_order,
                    record: record.name.clone(),
                }),
            _ => None,
        })
        .collect();
    if !found.iter().any(|layout| layout.record.eq_ignore_ascii_case("*Model_Space")) {
        found.push(LayoutInfo { name: "Model".to_string(), tab: 0, record: "*Model_Space".to_string() });
    }
    found.sort_by(|a, b| (a.tab, &a.name).cmp(&(b.tab, &b.name)));
    found
}

// ---------------------------------------------------------------- numbers

/// Metres and degrees to a micrometre and a millionth of a degree, without a negative zero.
fn round(value: f64) -> f64 {
    let rounded = (value * 1e6).round() / 1e6;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn degrees(radians: f64) -> f64 {
    let d = round(radians.to_degrees().rem_euclid(360.0));
    if d >= 360.0 {
        0.0
    } else {
        d
    }
}

/// How an entity's own plane (its extrusion) lies: the plan seen from above, or from below
/// (mirrored in x, as a mirrored arc or block is often stored). Anything tilted is not a plan.
#[derive(Clone, Copy)]
enum Plane {
    Above,
    Below,
}

fn plane(normal: Vector3) -> Option<Plane> {
    if normal.x.abs() > 1e-9 || normal.y.abs() > 1e-9 {
        return None;
    }
    // A zero normal is a file that left it unset: the default, +Z.
    Some(if normal.z < 0.0 { Plane::Below } else { Plane::Above })
}

/// A point of the entity's own coordinate system on the plan, in drawing units.
fn on_plan(plane: Plane, x: f64, y: f64) -> [f64; 2] {
    match plane {
        Plane::Above => [x, y],
        Plane::Below => [-x, y],
    }
}

/// An angle of the entity's own coordinate system, as seen on the plan.
fn plan_angle(plane: Plane, radians: f64) -> f64 {
    match plane {
        Plane::Above => radians,
        Plane::Below => PI - radians,
    }
}

#[derive(Clone, Copy)]
struct Bounds {
    min: [f64; 2],
    max: [f64; 2],
}

impl Bounds {
    fn of(point: [f64; 2]) -> Self {
        Bounds { min: point, max: point }
    }
    fn add(&mut self, point: [f64; 2]) {
        for axis in 0..2 {
            self.min[axis] = self.min[axis].min(point[axis]);
            self.max[axis] = self.max[axis].max(point[axis]);
        }
    }
    fn join(a: Option<Bounds>, b: Option<Bounds>) -> Option<Bounds> {
        match (a, b) {
            (Some(mut a), Some(b)) => {
                a.add(b.min);
                a.add(b.max);
                Some(a)
            }
            (a, None) => a,
            (None, b) => b,
        }
    }
    fn from_points(points: impl IntoIterator<Item = [f64; 2]>) -> Option<Bounds> {
        let mut bounds: Option<Bounds> = None;
        for point in points.into_iter().filter(|p| p[0].is_finite() && p[1].is_finite()) {
            match bounds.as_mut() {
                Some(b) => b.add(point),
                None => bounds = Some(Bounds::of(point)),
            }
        }
        bounds
    }
    fn scaled(self, k: f64) -> Bounds {
        Bounds { min: [self.min[0] * k, self.min[1] * k], max: [self.max[0] * k, self.max[1] * k] }
    }
    fn meets(&self, other: &[f64; 4]) -> bool {
        self.min[0] <= other[2] && self.max[0] >= other[0] && self.min[1] <= other[3] && self.max[1] >= other[1]
    }
    fn json(&self) -> Value {
        json!({ "min": [round(self.min[0]), round(self.min[1])], "max": [round(self.max[0]), round(self.max[1])] })
    }
}

// ---------------------------------------------------------------- extents, in drawing units

struct Measurer<'a> {
    doc: &'a CadDocument,
    /// Each block's extents about its base point, so a block inserted many times is measured once.
    blocks: HashMap<String, Option<Bounds>>,
}

impl Measurer<'_> {
    /// An entity's extents on the plan in drawing units, or `None` when it has no plan position.
    /// Text counts by its position; an insert by its block's contents.
    fn bounds(&mut self, entity: &EntityType, depth: usize) -> Option<Bounds> {
        match entity {
            EntityType::Line(line) => Bounds::from_points([[line.start.x, line.start.y], [line.end.x, line.end.y]]),
            EntityType::Point(point) => Bounds::from_points([[point.location.x, point.location.y]]),
            EntityType::Face3D(face) => Bounds::from_points(
                [face.first_corner, face.second_corner, face.third_corner, face.fourth_corner].map(|c| [c.x, c.y]),
            ),
            EntityType::Solid(solid) => {
                let p = plane(solid.normal)?;
                Bounds::from_points(
                    [solid.first_corner, solid.second_corner, solid.third_corner, solid.fourth_corner]
                        .map(|c| on_plan(p, c.x, c.y)),
                )
            }
            EntityType::Circle(circle) => {
                let p = plane(circle.normal)?;
                let [x, y] = on_plan(p, circle.center.x, circle.center.y);
                let r = circle.radius;
                Bounds::from_points([[x - r, y - r], [x + r, y + r]])
            }
            EntityType::Arc(arc) => {
                let p = plane(arc.normal)?;
                let (start, end) = match p {
                    Plane::Above => (arc.start_angle, arc.end_angle),
                    Plane::Below => (plan_angle(p, arc.end_angle), plan_angle(p, arc.start_angle)),
                };
                arc_bounds(on_plan(p, arc.center.x, arc.center.y), arc.radius, start, end)
            }
            EntityType::Ellipse(ellipse) => {
                let r = (ellipse.major_axis.x.powi(2) + ellipse.major_axis.y.powi(2)).sqrt();
                let (x, y) = (ellipse.center.x, ellipse.center.y);
                Bounds::from_points([[x - r, y - r], [x + r, y + r]])
            }
            EntityType::LwPolyline(_) | EntityType::Polyline2D(_) | EntityType::Polyline3D(_) | EntityType::Polyline(_) => {
                let (points, arcs) = polyline_geometry(entity)?.1;
                let mut bounds = Bounds::from_points(points);
                for arc in arcs {
                    bounds = Bounds::join(bounds, arc_bounds(arc.centre, arc.radius, arc.start, arc.end));
                }
                bounds
            }
            EntityType::Text(text) => {
                let p = plane(text.normal)?;
                Bounds::from_points([on_plan(p, text.insertion_point.x, text.insertion_point.y)])
            }
            EntityType::MText(text) => Bounds::from_points([[text.insertion_point.x, text.insertion_point.y]]),
            EntityType::Dimension(dimension) => {
                let base = dimension.base();
                Bounds::from_points([[base.definition_point.x, base.definition_point.y]])
            }
            EntityType::Insert(insert) => self.insert_bounds(insert, depth),
            _ => None,
        }
    }

    fn insert_bounds(&mut self, insert: &Insert, depth: usize) -> Option<Bounds> {
        let local = self.block_bounds(&insert.block_name, depth + 1);
        let transform = insert.get_transform();
        let corners = match local {
            Some(b) => vec![[b.min[0], b.min[1]], [b.max[0], b.min[1]], [b.min[0], b.max[1]], [b.max[0], b.max[1]]],
            None => vec![[0.0, 0.0]],
        };
        Bounds::from_points(corners.into_iter().map(|[x, y]| {
            let p = transform.apply(Vector3::new(x, y, 0.0));
            [p.x, p.y]
        }))
    }

    /// A block's extents about its base point; `None` when it draws nothing measurable, is an
    /// external reference, nests too deep or contains itself.
    fn block_bounds(&mut self, name: &str, depth: usize) -> Option<Bounds> {
        if let Some(known) = self.blocks.get(name) {
            return *known;
        }
        if depth > MAX_BLOCK_DEPTH {
            return None;
        }
        // Until it is answered, a block reached again through itself measures nothing.
        self.blocks.insert(name.to_string(), None);
        let doc = self.doc;
        let base = block_base(doc, name);
        let mut bounds = None;
        for entity in doc.entities_in_block(name) {
            bounds = Bounds::join(bounds, self.bounds(entity, depth));
        }
        let bounds = bounds.map(|b| Bounds {
            min: [b.min[0] - base.x, b.min[1] - base.y],
            max: [b.max[0] - base.x, b.max[1] - base.y],
        });
        self.blocks.insert(name.to_string(), bounds);
        bounds
    }
}

/// The extents of an arc turning counter-clockwise from `start` to `end` (radians): its ends and
/// the quarter points it passes. Equal ends are a whole circle.
fn arc_bounds(centre: [f64; 2], radius: f64, start: f64, end: f64) -> Option<Bounds> {
    let sweep = match (end - start).rem_euclid(2.0 * PI) {
        s if s == 0.0 => 2.0 * PI,
        s => s,
    };
    let at = |a: f64| [centre[0] + radius * a.cos(), centre[1] + radius * a.sin()];
    let quarters = (0..4)
        .map(|k| f64::from(k) * PI / 2.0)
        .filter(|a| (a - start).rem_euclid(2.0 * PI) <= sweep)
        .map(at);
    Bounds::from_points([at(start), at(end)].into_iter().chain(quarters))
}

fn block_base(doc: &CadDocument, name: &str) -> Vector3 {
    let Some(record) = doc.block_records.get(name) else {
        return Vector3::new(0.0, 0.0, 0.0);
    };
    doc.get_entity(record.block_entity_handle)
        .and_then(|entity| match entity {
            EntityType::Block(block) => Some(block.base_point),
            _ => None,
        })
        .unwrap_or(record.base_point)
}

// ---------------------------------------------------------------- polylines

struct PlanArc {
    /// The polyline segment it replaces, from point `segment` to the next.
    segment: usize,
    centre: [f64; 2],
    radius: f64,
    /// Counter-clockwise from `start` to `end`, radians, on the plan.
    start: f64,
    end: f64,
}

/// A polyline's points on the plan, its closed flag and its bulged segments as arcs, in drawing
/// units. `None` for a polyline whose plane is not the plan.
#[allow(clippy::type_complexity)]
fn polyline_geometry(entity: &EntityType) -> Option<(bool, (Vec<[f64; 2]>, Vec<PlanArc>))> {
    // (point in the entity's own coordinates, bulge)
    let (p, closed, vertices): (Plane, bool, Vec<([f64; 2], f64)>) = match entity {
        EntityType::LwPolyline(pl) => (
            plane(pl.normal)?,
            pl.is_closed,
            pl.vertices.iter().map(|v| ([v.location.x, v.location.y], v.bulge)).collect(),
        ),
        EntityType::Polyline2D(pl) => (
            plane(pl.normal)?,
            pl.is_closed(),
            pl.vertices
                .iter()
                // A spline-fit polyline's frame vertices are its control net, not its shape.
                .filter(|v| v.flags.bits() & 16 == 0)
                .map(|v| ([v.location.x, v.location.y], v.bulge))
                .collect(),
        ),
        EntityType::Polyline3D(pl) => (
            Plane::Above,
            pl.flags.closed,
            pl.vertices.iter().map(|v| ([v.position.x, v.position.y], 0.0)).collect(),
        ),
        EntityType::Polyline(pl) => (
            Plane::Above,
            pl.flags.is_closed(),
            pl.vertices.iter().map(|v| ([v.location.x, v.location.y], 0.0)).collect(),
        ),
        _ => return None,
    };
    let n = vertices.len();
    let mut arcs = Vec::new();
    for (i, (from, bulge)) in vertices.iter().enumerate() {
        if *bulge == 0.0 || !bulge.is_finite() || (i + 1 == n && !closed) {
            continue;
        }
        let to = vertices[(i + 1) % n].0;
        let (dx, dy) = (to[0] - from[0], to[1] - from[1]);
        let chord = (dx * dx + dy * dy).sqrt();
        if chord == 0.0 {
            continue;
        }
        // The centre is off the chord's middle along its left normal; a positive bulge turns
        // counter-clockwise from `from` to `to`.
        let offset = (1.0 - bulge * bulge) / (4.0 * bulge);
        let centre = [(from[0] + to[0]) / 2.0 - dy * offset, (from[1] + to[1]) / 2.0 + dx * offset];
        let radius = chord * (1.0 + bulge * bulge) / (4.0 * bulge.abs());
        let angle = |q: [f64; 2]| (q[1] - centre[1]).atan2(q[0] - centre[0]);
        let (start, end) = if *bulge > 0.0 { (angle(*from), angle(to)) } else { (angle(to), angle(*from)) };
        let (start, end) = match p {
            Plane::Above => (start, end),
            // Seen from below, counter-clockwise turns the other way: swap the ends.
            Plane::Below => (plan_angle(p, end), plan_angle(p, start)),
        };
        arcs.push(PlanArc { segment: i, centre: on_plan(p, centre[0], centre[1]), radius, start, end });
    }
    let points = vertices.iter().map(|(q, _)| on_plan(p, q[0], q[1])).collect();
    Some((closed, (points, arcs)))
}

// ---------------------------------------------------------------- entities as records

/// The plan in metres: a drawing-unit length or point times the drawing's metres per unit.
struct Plan {
    k: f64,
}

impl Plan {
    fn len(&self, v: f64) -> f64 {
        round(v * self.k)
    }
    fn pt(&self, p: [f64; 2]) -> Value {
        json!([round(p[0] * self.k), round(p[1] * self.k)])
    }
    fn wcs(&self, p: Vector3) -> Value {
        self.pt([p.x, p.y])
    }
}

/// Why an entity of a selected layer is not in `entities`.
enum Left {
    /// A kind this tool does not write (hatches, splines, leaders and the like).
    Kind,
    /// Its plane is tilted from the plan.
    NotPlan,
}

fn handle_text(entity: &EntityType) -> Option<String> {
    let handle = entity.common().handle;
    (!handle.is_null()).then(|| format!("{:X}", handle.value()))
}

fn record(plan: &Plan, entity: &EntityType) -> Result<Value, Left> {
    let mut object = match entity {
        EntityType::Line(line) => json!({
            "type": "line",
            "from": plan.wcs(line.start),
            "to": plan.wcs(line.end),
        }),
        EntityType::Point(point) => json!({ "type": "point", "at": plan.wcs(point.location) }),
        EntityType::LwPolyline(_) | EntityType::Polyline2D(_) | EntityType::Polyline3D(_) | EntityType::Polyline(_) => {
            let (closed, (points, arcs)) = polyline_geometry(entity).ok_or(Left::NotPlan)?;
            let mut object = json!({
                "type": "polyline",
                "closed": closed,
                "points": points.iter().map(|p| plan.pt(*p)).collect::<Vec<_>>(),
            });
            if !arcs.is_empty() {
                object["arcs"] = arcs
                    .iter()
                    .map(|arc| {
                        json!({
                            "segment": arc.segment,
                            "centre": plan.pt(arc.centre),
                            "radius": plan.len(arc.radius),
                            "start": degrees(arc.start),
                            "end": degrees(arc.end),
                        })
                    })
                    .collect();
            }
            object
        }
        EntityType::Circle(circle) => {
            let p = plane(circle.normal).ok_or(Left::NotPlan)?;
            json!({
                "type": "circle",
                "centre": plan.pt(on_plan(p, circle.center.x, circle.center.y)),
                "radius": plan.len(circle.radius),
            })
        }
        EntityType::Arc(arc) => {
            let p = plane(arc.normal).ok_or(Left::NotPlan)?;
            let (start, end) = match p {
                Plane::Above => (arc.start_angle, arc.end_angle),
                Plane::Below => (plan_angle(p, arc.end_angle), plan_angle(p, arc.start_angle)),
            };
            json!({
                "type": "arc",
                "centre": plan.pt(on_plan(p, arc.center.x, arc.center.y)),
                "radius": plan.len(arc.radius),
                "start": degrees(start),
                "end": degrees(end),
            })
        }
        EntityType::Ellipse(ellipse) => {
            let p = plane(ellipse.normal).ok_or(Left::NotPlan)?;
            let major = [ellipse.major_axis.x, ellipse.major_axis.y];
            let full = (ellipse.end_parameter - ellipse.start_parameter).abs() >= 2.0 * PI - 1e-9;
            if (ellipse.minor_axis_ratio - 1.0).abs() < 1e-9 {
                // A circle or an arc that an insert's explosion wrote as an ellipse.
                let radius = (major[0] * major[0] + major[1] * major[1]).sqrt();
                let axis = major[1].atan2(major[0]);
                let centre = plan.pt(on_plan(p, ellipse.center.x, ellipse.center.y));
                if full {
                    json!({ "type": "circle", "centre": centre, "radius": plan.len(radius) })
                } else {
                    let (start, end) = (axis + ellipse.start_parameter, axis + ellipse.end_parameter);
                    let (start, end) = match p {
                        Plane::Above => (start, end),
                        Plane::Below => (plan_angle(p, end), plan_angle(p, start)),
                    };
                    json!({
                        "type": "arc",
                        "centre": centre,
                        "radius": plan.len(radius),
                        "start": degrees(start),
                        "end": degrees(end),
                    })
                }
            } else {
                let axis = on_plan(p, major[0], major[1]);
                json!({
                    "type": "ellipse",
                    "centre": plan.pt(on_plan(p, ellipse.center.x, ellipse.center.y)),
                    "majorAxis": plan.pt(axis),
                    "ratio": round(ellipse.minor_axis_ratio),
                    "start": degrees(ellipse.start_parameter),
                    "end": degrees(ellipse.end_parameter),
                    "mirrored": matches!(p, Plane::Below),
                })
            }
        }
        EntityType::Text(text) => {
            let p = plane(text.normal).ok_or(Left::NotPlan)?;
            let mut object = json!({
                "type": "text",
                "text": parse_plain_text(&text.value).to_plain_text(),
                "position": plan.pt(on_plan(p, text.insertion_point.x, text.insertion_point.y)),
                "height": plan.len(text.height),
                "rotation": degrees(plan_angle(p, text.rotation)),
            });
            if let Some(anchor) = text.alignment_point {
                object["alignment"] = plan.pt(on_plan(p, anchor.x, anchor.y));
            }
            object
        }
        EntityType::MText(text) => {
            plane(text.normal).ok_or(Left::NotPlan)?;
            let rotation = text.dwg_x_direction.map_or(text.rotation, |d| d.y.atan2(d.x));
            json!({
                "type": "mtext",
                "text": parse_mtext(&text.value, true).to_plain_text(),
                "position": plan.wcs(text.insertion_point),
                "height": plan.len(text.height),
                "rotation": degrees(rotation),
            })
        }
        EntityType::Insert(insert) => {
            let p = plane(insert.normal).ok_or(Left::NotPlan)?;
            let (mut sx, sy) = (insert.x_scale(), insert.y_scale());
            let rotation = match p {
                Plane::Above => insert.rotation,
                // Seen from below, a block is mirrored in x and turned the other way.
                Plane::Below => {
                    sx = -sx;
                    -insert.rotation
                }
            };
            let mut object = json!({
                "type": "insert",
                "block": insert.block_name,
                "position": plan.pt(on_plan(p, insert.insert_point.x, insert.insert_point.y)),
                "rotation": degrees(rotation),
                "scale": [round(sx), round(sy)],
            });
            if insert.is_minsert() {
                object["array"] = json!({
                    "columns": insert.column_count,
                    "rows": insert.row_count,
                    "columnSpacing": plan.len(insert.column_spacing),
                    "rowSpacing": plan.len(insert.row_spacing),
                });
            }
            let attributes: Vec<Value> = insert.attributes.iter().filter_map(|a| attribute(plan, a)).collect();
            if !attributes.is_empty() {
                object["attributes"] = Value::Array(attributes);
            }
            object
        }
        EntityType::Dimension(dimension) => dimension_record(plan, dimension),
        _ => return Err(Left::Kind),
    };
    // Type, layer and handle first, so a person reading the JSON sees what each record is.
    let mut head = Map::new();
    let Value::Object(fields) = object.take() else { unreachable!("every record is an object") };
    head.insert("type".to_string(), fields["type"].clone());
    head.insert("layer".to_string(), json!(entity.common().layer));
    if let Some(handle) = handle_text(entity) {
        head.insert("handle".to_string(), json!(handle));
    }
    head.extend(fields.into_iter().filter(|(key, _)| key != "type"));
    Ok(Value::Object(head))
}

fn attribute(plan: &Plan, a: &AttributeEntity) -> Option<Value> {
    let p = plane(a.normal)?;
    let text = match &a.embedded_mtext {
        Some(mtext) if a.is_multiline => parse_mtext(&mtext.value, true).to_plain_text(),
        _ => parse_plain_text(&a.value).to_plain_text(),
    };
    let mut object = json!({
        "tag": a.tag,
        "text": text,
        "position": plan.pt(on_plan(p, a.insertion_point.x, a.insertion_point.y)),
        "height": plan.len(a.height),
        "rotation": degrees(plan_angle(p, a.rotation)),
    });
    if a.flags.invisible {
        object["hidden"] = json!(true);
    }
    Some(object)
}

fn dimension_record(plan: &Plan, dimension: &Dimension) -> Value {
    let base = dimension.base();
    let (kind, points): (&str, Vec<(&str, Vector3)>) = match dimension {
        Dimension::Linear(d) => ("linear", vec![("first", d.first_point), ("second", d.second_point), ("line", d.definition_point)]),
        Dimension::Aligned(d) => ("aligned", vec![("first", d.first_point), ("second", d.second_point), ("line", d.definition_point)]),
        Dimension::Radius(d) => ("radius", vec![("definition", d.definition_point), ("vertex", d.angle_vertex)]),
        Dimension::Diameter(d) => ("diameter", vec![("definition", d.definition_point), ("vertex", d.angle_vertex)]),
        Dimension::Angular2Ln(d) => ("angular", vec![("first", d.first_point), ("second", d.second_point), ("vertex", d.angle_vertex)]),
        Dimension::Angular3Pt(d) => ("angular", vec![("first", d.first_point), ("second", d.second_point), ("vertex", d.angle_vertex)]),
        Dimension::Ordinate(d) => ("ordinate", vec![("feature", d.feature_location), ("leader", d.leader_endpoint)]),
        Dimension::Arc(d) => ("arc-length", vec![("first", d.first_extension_point), ("second", d.second_extension_point), ("centre", d.center_point)]),
        Dimension::LargeRadial(d) => ("large-radial", vec![("definition", d.definition_point), ("chord", d.chord_point)]),
    };
    let measured = dimension.measurement();
    let angular = matches!(dimension, Dimension::Angular2Ln(_) | Dimension::Angular3Pt(_));
    let mut object = json!({
        "type": "dimension",
        "kind": kind,
        // Degrees for an angle; metres for every other kind.
        "measurement": if angular { round(measured) } else { plan.len(measured) },
        "points": points.into_iter().map(|(name, p)| (name.to_string(), plan.wcs(p))).collect::<Map<_, _>>(),
        "textPosition": plan.wcs(base.text_middle_point),
    });
    // What the drawing prints instead of the measurement, when it says something else.
    let printed = base.user_text.as_deref().unwrap_or(&base.text);
    if !printed.is_empty() && printed != "<>" {
        object["text"] = json!(parse_mtext(printed, true).to_plain_text());
    }
    object
}

/// An insert's block contents in the insert's world, nested inserts exploded too; layer-0
/// contents take the insert's layer, as AutoCAD draws them. Attributes come as text records.
fn explode(doc: &CadDocument, insert: &Insert, depth: usize, out: &mut Vec<EntityType>, attributes: &mut Vec<AttributeEntity>) {
    attributes.extend(insert.attributes.iter().cloned());
    if depth >= MAX_BLOCK_DEPTH {
        return;
    }
    let Some(record) = doc.block_records.get(&insert.block_name) else {
        return;
    };
    if record.flags.is_xref || record.flags.is_xref_overlay || record.flags.is_external {
        return;
    }
    let base = block_base(doc, &insert.block_name);
    let to_base = Transform::from_translation(base * -1.0);
    let contents: Vec<EntityType> = doc
        .entities_in_block(&insert.block_name)
        .map(|entity| {
            let mut entity = entity.clone();
            entity.as_entity_mut().apply_transform(&to_base);
            entity
        })
        .collect();
    for part in insert.explode(&contents) {
        match part {
            EntityType::Insert(inner) => explode(doc, &inner, depth + 1, out, attributes),
            EntityType::AttributeDefinition(_) => {}
            other => out.push(other),
        }
    }
}

// ---------------------------------------------------------------- the two answers

fn run(args: &Args) -> Result<String, Stop> {
    let (doc, mut facts) = read(&args.drawing)?;
    let units = units(&doc, args.units);
    let (space_name, record_name) = space_record(&doc, args.layout.as_deref())?;
    facts.insert("extract".to_string(), json!(FORMAT));
    facts.insert("tool".to_string(), json!({ "acadrust": ACADRUST, "cli": env!("CARGO_PKG_VERSION") }));
    facts.insert(
        "units".to_string(),
        json!({
            "insunits": units.code,
            "name": units.name,
            "metresPerUnit": units.metres_per_unit,
            "evidence": units.evidence,
        }),
    );
    facts.insert("space".to_string(), json!(space_name));
    let plan = Plan { k: units.metres_per_unit };
    let answer = match &args.layers {
        None => summary(&doc, &record_name, &plan, facts),
        Some(layers) => extract(&doc, &record_name, &plan, args, layers, facts)?,
    };
    let text = answer.to_string();
    if text.len() > args.max_bytes {
        return Err(over_cap(args.max_bytes, text.len()));
    }
    Ok(text)
}

fn over_cap(cap: usize, at_least: usize) -> Stop {
    stop(
        3,
        format!(
            "the answer is at least {at_least} bytes, over --max-bytes {cap}; nothing was printed. Name fewer layers, add --bbox, or raise --max-bytes"
        ),
    )
}

fn summary(doc: &CadDocument, record_name: &str, plan: &Plan, mut facts: Map<String, Value>) -> Value {
    let mut measurer = Measurer { doc, blocks: HashMap::new() };
    // layer name -> (kind -> count, extents in drawing units)
    let mut layers: BTreeMap<String, (BTreeMap<&'static str, usize>, Option<Bounds>)> = BTreeMap::new();
    let mut inserts: BTreeMap<String, usize> = BTreeMap::new();
    let mut total = 0usize;
    for entity in doc.entities_in_block(record_name) {
        total += 1;
        let entry = layers.entry(entity.common().layer.clone()).or_default();
        *entry.0.entry(entity.as_entity().entity_type()).or_insert(0) += 1;
        entry.1 = Bounds::join(entry.1, measurer.bounds(entity, 0));
        if let EntityType::Insert(insert) = entity {
            *inserts.entry(insert.block_name.clone()).or_insert(0) += 1;
        }
    }
    let mut extents = None;
    let table: HashMap<String, (bool, bool)> = doc
        .layers
        .iter()
        .map(|layer| (layer.name.to_ascii_uppercase(), (layer.is_off(), layer.is_frozen())))
        .collect();
    let layers: Vec<Value> = layers
        .into_iter()
        .map(|(name, (kinds, bounds))| {
            extents = Bounds::join(extents, bounds);
            let mut object = json!({
                "name": name,
                "entities": kinds.values().sum::<usize>(),
                "kinds": kinds,
                "extents": bounds.map(|b| b.scaled(plan.k).json()),
            });
            let (off, frozen) = table.get(&name.to_ascii_uppercase()).copied().unwrap_or_default();
            if off {
                object["off"] = json!(true);
            }
            if frozen {
                object["frozen"] = json!(true);
            }
            object
        })
        .collect();

    // Inserts inside other blocks' definitions, by the block they insert.
    let mut nested: BTreeMap<String, usize> = BTreeMap::new();
    for record in doc.block_records.iter().filter(|r| !is_space(&r.name)) {
        for entity in doc.entities_in_block(&record.name) {
            if let EntityType::Insert(insert) = entity {
                *nested.entry(insert.block_name.clone()).or_insert(0) += 1;
            }
        }
    }
    let names: BTreeMap<u64, &str> = doc.block_records.iter().map(|r| (r.handle.value(), r.name.as_str())).collect();
    let mut blocks: Vec<Value> = Vec::new();
    let mut records: Vec<_> = doc.block_records.iter().filter(|r| !is_space(&r.name)).collect();
    records.sort_by(|a, b| a.name.cmp(&b.name));
    for record in records {
        let top = inserts.get(&record.name).copied().unwrap_or(0);
        let inner = nested.get(&record.name).copied().unwrap_or(0);
        if top + inner == 0 {
            continue;
        }
        let contents: Vec<&EntityType> = doc.entities_in_block(&record.name).collect();
        let used: BTreeSet<&str> = contents.iter().map(|e| e.common().layer.as_str()).collect();
        let mut object = json!({
            "name": record.name,
            "inserts": top,
            "entities": contents.len(),
            "layers": used,
        });
        if inner > 0 {
            object["nestedInserts"] = json!(inner);
        }
        // A dynamic block's inserts name an anonymous copy (*U...); this is the block it shows.
        if let Some(definition) = doc.dynamic_block_definition(record.handle) {
            if definition != record.handle {
                if let Some(name) = names.get(&definition.value()) {
                    object["dynamicBlock"] = json!(name);
                }
            }
        }
        if record.flags.is_xref || record.flags.is_xref_overlay {
            object["externalReference"] = json!(true);
        }
        blocks.push(object);
    }

    let layouts: Vec<Value> = layouts(doc)
        .into_iter()
        .map(|layout| {
            let contents: Vec<&EntityType> = doc.entities_in_block(&layout.record).collect();
            let viewports = contents.iter().filter(|e| matches!(e, EntityType::Viewport(_))).count();
            json!({ "name": layout.name, "tab": layout.tab, "entities": contents.len(), "viewports": viewports })
        })
        .collect();

    facts.insert("extents".to_string(), extents.map_or(Value::Null, |b| b.scaled(plan.k).json()));
    facts.insert("entities".to_string(), json!(total));
    facts.insert("layers".to_string(), Value::Array(layers));
    facts.insert("blocks".to_string(), Value::Array(blocks));
    facts.insert("layouts".to_string(), Value::Array(layouts));
    Value::Object(facts)
}

fn is_space(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper == "*MODEL_SPACE" || upper.starts_with("*PAPER_SPACE")
}

fn extract(
    doc: &CadDocument,
    record_name: &str,
    plan: &Plan,
    args: &Args,
    wanted: &[String],
    mut facts: Map<String, Value>,
) -> Result<Value, Stop> {
    // Layer names are matched as AutoCAD does, without regard to case.
    let known: HashMap<String, &str> = doc.layers.iter().map(|l| (l.name.to_ascii_uppercase(), l.name.as_str())).collect();
    let mut selected: BTreeSet<String> = BTreeSet::new();
    for name in wanted {
        match known.get(&name.to_ascii_uppercase()) {
            Some(_) => {
                selected.insert(name.to_ascii_uppercase());
            }
            None => return Err(stop(5, format!("no layer named \"{name}\"; --summary lists the layers"))),
        }
    }
    let all_layers = wanted.is_empty();
    let chosen = |layer: &str| all_layers || selected.contains(&layer.to_ascii_uppercase());
    let bbox = args.bbox.map(|[x0, y0, x1, y1]| [x0 / plan.k, y0 / plan.k, x1 / plan.k, y1 / plan.k]);
    let mut measurer = Measurer { doc, blocks: HashMap::new() };
    let inside = |entity: &EntityType, measurer: &mut Measurer| match bbox {
        None => true,
        Some(b) => measurer.bounds(entity, 0).is_some_and(|bounds| bounds.meets(&b)),
    };

    let mut entities: Vec<Value> = Vec::new();
    let mut bytes = 0usize;
    // (layer, kind, reason) -> count
    let mut omitted: BTreeMap<(String, &'static str, &'static str), usize> = BTreeMap::new();
    let keep = |value: Value, bytes: &mut usize, entities: &mut Vec<Value>| -> Result<(), Stop> {
        *bytes += value.to_string().len() + 1;
        if *bytes > args.max_bytes {
            return Err(over_cap(args.max_bytes, *bytes));
        }
        entities.push(value);
        Ok(())
    };
    let leave = |entity: &EntityType, left: Left, omitted: &mut BTreeMap<_, usize>| {
        let reason = match left {
            Left::Kind => "not extracted",
            Left::NotPlan => "not parallel to the plan",
        };
        *omitted.entry((entity.common().layer.clone(), entity.as_entity().entity_type(), reason)).or_insert(0) += 1;
    };

    for entity in doc.entities_in_block(record_name) {
        if let (true, EntityType::Insert(insert)) = (args.explode, entity) {
            let mut parts = Vec::new();
            let mut attributes = Vec::new();
            explode(doc, insert, 0, &mut parts, &mut attributes);
            let source = handle_text(entity);
            let whole = chosen(&insert.common.layer);
            for part in &parts {
                if !(whole || chosen(&part.common().layer)) || !inside(part, &mut measurer) {
                    continue;
                }
                match record(plan, part) {
                    Ok(mut value) => {
                        if let Some(source) = &source {
                            value["insert"] = json!(source);
                        }
                        keep(value, &mut bytes, &mut entities)?;
                    }
                    Err(left) => leave(part, left, &mut omitted),
                }
            }
            for a in attributes.iter().filter(|a| whole || chosen(&a.common.layer)) {
                let Some(Value::Object(fields)) = attribute(plan, a) else { continue };
                if let Some(b) = bbox {
                    let p = [a.insertion_point.x, a.insertion_point.y];
                    if !Bounds::of(p).meets(&b) {
                        continue;
                    }
                }
                let mut value = Map::new();
                value.insert("type".to_string(), json!("attribute"));
                value.insert("layer".to_string(), json!(a.common.layer));
                if let Some(source) = &source {
                    value.insert("insert".to_string(), json!(source));
                }
                value.extend(fields);
                keep(Value::Object(value), &mut bytes, &mut entities)?;
            }
            continue;
        }
        if !chosen(&entity.common().layer) || !inside(entity, &mut measurer) {
            continue;
        }
        match record(plan, entity) {
            Ok(value) => keep(value, &mut bytes, &mut entities)?,
            Err(left) => leave(entity, left, &mut omitted),
        }
    }

    let mut names: Vec<&str> = selected.iter().filter_map(|upper| known.get(upper).copied()).collect();
    names.sort_unstable();
    // `null`: every layer, inside the box.
    facts.insert("layers".to_string(), if all_layers { Value::Null } else { json!(names) });
    facts.insert(
        "bbox".to_string(),
        args.bbox.map_or(Value::Null, |[x0, y0, x1, y1]| json!({ "min": [x0, y0], "max": [x1, y1] })),
    );
    facts.insert("explode".to_string(), json!(args.explode));
    facts.insert("count".to_string(), json!(entities.len()));
    facts.insert("entities".to_string(), Value::Array(entities));
    facts.insert(
        "omitted".to_string(),
        Value::Array(
            omitted
                .into_iter()
                .map(|((layer, kind, reason), count)| json!({ "layer": layer, "kind": kind, "reason": reason, "count": count }))
                .collect(),
        ),
    );
    Ok(Value::Object(facts))
}
