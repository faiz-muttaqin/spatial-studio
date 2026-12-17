//! acadrust-extract on this folder's fixtures, run as an agent runs it: the built binary, its
//! stdout parsed as JSON. `plan-2d.dxf` is described in fixtures/README.txt.

use std::path::PathBuf;
use std::process::{Command, Output};

use serde_json::{json, Value};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name)
}

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_acadrust-extract")).args(args).output().expect("the binary runs")
}

/// The JSON a successful run printed.
fn answer(args: &[&str]) -> Value {
    let output = run(args);
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).expect("stdout is one JSON value")
}

fn plan(args: &[&str]) -> Value {
    let path = fixture("plan-2d.dxf");
    let mut all = vec![path.to_str().unwrap()];
    all.extend_from_slice(args);
    answer(&all)
}

/// The records of an extraction with the given handle, or from the insert with that handle.
fn by_handle<'a>(answer: &'a Value, handle: &str) -> Vec<&'a Value> {
    answer["entities"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["handle"] == handle || e["insert"] == handle)
        .collect()
}

#[test]
fn the_summary_names_units_extents_layers_blocks_and_layouts() {
    let summary = plan(&["--summary"]);
    assert_eq!(summary["extract"], 1);
    assert_eq!(summary["drawing"]["format"], "dxf");
    assert_eq!(
        summary["units"],
        json!({ "insunits": 5, "name": "centimeters", "metresPerUnit": 0.01, "evidence": "file-header" })
    );
    assert_eq!(summary["space"], "Model");
    assert_eq!(summary["extents"], json!({ "min": [0.0, -1.0], "max": [8.0, 6.0] }));
    assert_eq!(summary["entities"], 21);

    let layers = summary["layers"].as_array().unwrap();
    let names: Vec<&str> = layers.iter().map(|l| l["name"].as_str().unwrap()).collect();
    // Only layers that draw something here; UNUSED is in the table and not listed.
    assert_eq!(names, ["DIM", "DOOR", "FURN", "GRID", "ROOM", "WALL", "WINDOW"]);
    let layer = |name: &str| layers.iter().find(|l| l["name"] == name).unwrap();
    assert_eq!(layer("WALL")["entities"], 10);
    assert_eq!(layer("WALL")["kinds"], json!({ "ARC": 1, "LINE": 6, "LWPOLYLINE": 3 }));
    assert_eq!(layer("WALL")["extents"], json!({ "min": [0.0, 0.0], "max": [8.0, 6.0] }));
    // A door's extents are its leaf and swing, not the swing's whole circle.
    assert_eq!(layer("DOOR")["extents"], json!({ "min": [1.1, 0.0], "max": [4.05, 3.4] }));
    assert_eq!(layer("FURN")["frozen"], true);
    assert_eq!(layer("GRID")["off"], true);
    assert!(layer("WALL").get("off").is_none() && layer("WALL").get("frozen").is_none());

    assert_eq!(
        summary["blocks"],
        json!([
            { "name": "DOOR", "inserts": 2, "entities": 2, "layers": ["0"] },
            { "name": "ROOMTAG", "inserts": 1, "entities": 2, "layers": ["0"] },
            { "name": "WIN", "inserts": 2, "entities": 2, "layers": ["0"] },
        ])
    );
    assert_eq!(
        summary["layouts"],
        json!([
            { "name": "Model", "tab": 0, "entities": 21, "viewports": 0 },
            { "name": "Layout1", "tab": 1, "entities": 1, "viewports": 0 },
        ])
    );
}

#[test]
fn walls_come_in_metres_with_bulges_as_arcs() {
    let walls = plan(&["--layers", "WALL"]);
    assert_eq!(walls["layers"], json!(["WALL"]));
    assert_eq!(walls["count"], 10);
    assert_eq!(walls["omitted"], json!([]));
    assert_eq!(
        by_handle(&walls, "40")[0],
        &json!({
            "type": "polyline", "layer": "WALL", "handle": "40", "closed": true,
            "points": [[0.0, 0.0], [8.0, 0.0], [8.0, 6.0], [0.0, 6.0]],
        })
    );
    assert_eq!(
        by_handle(&walls, "42")[0],
        &json!({ "type": "line", "layer": "WALL", "handle": "42", "from": [3.95, 0.2], "to": [3.95, 2.5] })
    );
    // Two half-circle bulges: the round column, counter-clockwise from start to end.
    assert_eq!(
        by_handle(&walls, "48")[0]["arcs"],
        json!([
            { "segment": 0, "centre": [6.0, 3.0], "radius": 0.15, "start": 180.0, "end": 0.0 },
            { "segment": 1, "centre": [6.0, 3.0], "radius": 0.15, "start": 0.0, "end": 180.0 },
        ])
    );
    // Stored mirrored (extrusion 0,0,-1) at OCS centre (-700, 100), 0 to 90 degrees.
    assert_eq!(
        by_handle(&walls, "49")[0],
        &json!({
            "type": "arc", "layer": "WALL", "handle": "49",
            "centre": [7.0, 1.0], "radius": 0.3, "start": 90.0, "end": 180.0,
        })
    );
}

#[test]
fn doors_are_inserts_or_exploded_into_their_geometry() {
    let doors = plan(&["--layers", "door"]);
    assert_eq!(doors["layers"], json!(["DOOR"]), "layer names match without regard to case");
    assert_eq!(
        doors["entities"],
        json!([
            { "type": "insert", "layer": "DOOR", "handle": "50", "block": "DOOR",
              "position": [4.05, 2.5], "rotation": 90.0, "scale": [1.0, 1.0] },
            { "type": "insert", "layer": "DOOR", "handle": "51", "block": "DOOR",
              "position": [2.0, 0.0], "rotation": 0.0, "scale": [-1.0, 1.0] },
        ])
    );

    let exploded = plan(&["--layers", "DOOR", "--explode"]);
    assert_eq!(exploded["explode"], true);
    assert_eq!(
        by_handle(&exploded, "50"),
        [
            &json!({ "type": "line", "layer": "DOOR", "from": [4.05, 2.5], "to": [3.15, 2.5], "insert": "50" }),
            &json!({ "type": "arc", "layer": "DOOR", "centre": [4.05, 2.5], "radius": 0.9,
                     "start": 90.0, "end": 180.0, "insert": "50" }),
        ]
    );
    // The mirrored door swings the other way.
    assert_eq!(
        by_handle(&exploded, "51")[1],
        &json!({ "type": "arc", "layer": "DOOR", "centre": [2.0, 0.0], "radius": 0.9,
                 "start": 90.0, "end": 180.0, "insert": "51" })
    );
}

#[test]
fn room_labels_are_text_mtext_and_attributes() {
    let rooms = plan(&["--layers", "ROOM"]);
    assert_eq!(
        by_handle(&rooms, "54")[0],
        &json!({ "type": "text", "layer": "ROOM", "handle": "54", "text": "Living", "position": [1.75, 2.92],
                 "height": 0.2, "rotation": 0.0, "alignment": [2.0, 3.0] })
    );
    assert_eq!(by_handle(&rooms, "55")[0]["text"], "Bedroom\nEn-suite");
    assert_eq!(
        by_handle(&rooms, "56")[0]["attributes"],
        json!([{ "tag": "NAME", "text": "Kitchen", "position": [5.7, 1.42], "height": 0.16, "rotation": 0.0 }])
    );

    let exploded = plan(&["--layers", "ROOM", "--explode"]);
    let tag = by_handle(&exploded, "56");
    assert_eq!(tag[0], &json!({ "type": "circle", "layer": "ROOM", "centre": [6.0, 1.5], "radius": 0.4, "insert": "56" }));
    assert_eq!(
        tag[1],
        &json!({ "type": "attribute", "layer": "ROOM", "insert": "56", "tag": "NAME", "text": "Kitchen",
                 "position": [5.7, 1.42], "height": 0.16, "rotation": 0.0 })
    );
}

#[test]
fn a_dimension_gives_its_measurement_and_points() {
    let dims = plan(&["--layers", "DIM"]);
    assert_eq!(
        dims["entities"][0],
        json!({ "type": "dimension", "layer": "DIM", "handle": "59", "kind": "linear", "measurement": 8.0,
                "points": { "first": [0.0, 0.0], "second": [8.0, 0.0], "line": [8.0, -0.6] },
                "textPosition": [4.0, -0.5] })
    );
}

#[test]
fn kinds_it_does_not_write_are_counted() {
    let furniture = plan(&["--layers", "FURN"]);
    assert_eq!(furniture["count"], 1);
    assert_eq!(furniture["omitted"], json!([{ "layer": "FURN", "kind": "SOLID", "reason": "not extracted", "count": 1 }]));
}

#[test]
fn a_box_selects_by_extents_and_units_can_be_stated() {
    let boxed = plan(&["--layers", "WALL", "--bbox", "3.9,0,4.1,3"]);
    let handles: Vec<&str> = boxed["entities"].as_array().unwrap().iter().map(|e| e["handle"].as_str().unwrap()).collect();
    // The two outlines' extents cover the box; the partition's lower lines and jamb are in it.
    assert_eq!(handles, ["40", "41", "42", "44", "46"]);
    assert_eq!(boxed["bbox"], json!({ "min": [3.9, 0.0], "max": [4.1, 3.0] }));

    let everything = plan(&["--bbox", "5.5,2.5,6.5,3.5"]);
    assert_eq!(everything["layers"], Value::Null);
    assert_eq!(everything["count"], 3);

    let stated = plan(&["--units", "mm", "--layers", "DIM"]);
    assert_eq!(stated["units"]["evidence"], "override");
    assert_eq!(stated["entities"][0]["measurement"], 0.8);
}

#[test]
fn one_layout_instead_of_model_space() {
    let sheet = plan(&["--layout", "layout1", "--layers", "0"]);
    assert_eq!(sheet["space"], "Layout1");
    assert_eq!(sheet["entities"][0]["text"], "Sheet A1");
}

#[test]
fn the_other_fixtures_read_too() {
    let coverage = answer(&[fixture("coverage.dxf").to_str().unwrap(), "--summary"]);
    assert_eq!(coverage["units"]["name"], "inches");
    assert_eq!(coverage["entities"], 6);
    let dwg = answer(&[fixture("box-and-mesh.dwg").to_str().unwrap(), "--summary"]);
    assert_eq!(dwg["drawing"]["format"], "dwg");
    assert_eq!(dwg["extents"], json!({ "min": [0.0, 0.0], "max": [0.4, 0.3] }));
}

#[test]
fn the_same_drawing_prints_the_same_bytes() {
    let path = fixture("plan-2d.dxf");
    let args = [path.to_str().unwrap(), "--layers", "WALL,DOOR,ROOM,DIM", "--explode"];
    assert_eq!(run(&args).stdout, run(&args).stdout);
}

#[test]
fn refusals_say_why_and_print_nothing() {
    let path = fixture("plan-2d.dxf");
    let path = path.to_str().unwrap();
    let refused = |args: &[&str], status: i32, says: &str| {
        let output = run(args);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(status), "{args:?}: {stderr}");
        assert!(output.stdout.is_empty(), "{args:?} printed to stdout");
        assert!(stderr.contains(says), "{args:?}: {stderr}");
    };
    refused(&[path], 2, "give --summary, or --layers");
    refused(&[path, "--summary", "--layers", "WALL"], 2, "--summary takes no");
    refused(&[path, "--bbox", "1,1,0,0"], 2, "x0 < x1");
    refused(&[path, "--layers", "WALL", "--max-bytes", "300"], 3, "over --max-bytes 300");
    refused(&[path, "--layers", "WALLS"], 5, "no layer named \"WALLS\"");
    refused(&[path, "--summary", "--layout", "Sheet9"], 5, "no layout named \"Sheet9\"");

    let dir = std::env::temp_dir().join(format!("acadrust-extract-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let truncated = dir.join("truncated.dxf");
    std::fs::write(&truncated, &std::fs::read(fixture("plan-2d.dxf")).unwrap()[..2000]).unwrap();
    let text = dir.join("text.dxf");
    std::fs::write(&text, "not a drawing\n").unwrap();
    refused(&[truncated.to_str().unwrap(), "--summary"], 4, "ended before the EOF marker");
    refused(&[text.to_str().unwrap(), "--summary"], 4, "could not be read");
    refused(&[dir.join("missing.dxf").to_str().unwrap(), "--summary"], 4, "cannot open");
    std::fs::remove_dir_all(&dir).unwrap();
}
