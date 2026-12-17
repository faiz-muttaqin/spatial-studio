// Parser-only baseline for acadrust 0.6.9: read a DWG into a document and stop.
// Added to the crate as an example by env/README steps; no tessellation, no output file.
fn main() {
    let path = std::env::args().nth(1).expect("usage: parse_only <file.dwg>");
    match acadrust::DwgReader::from_file(&path).and_then(|mut reader| reader.read()) {
        Ok(document) => println!("{{\"ok\":true,\"entities\":{}}}", document.entities().count()),
        Err(error) => {
            println!("{{\"ok\":false,\"error\":{:?}}}", error.to_string());
            std::process::exit(1);
        }
    }
}
