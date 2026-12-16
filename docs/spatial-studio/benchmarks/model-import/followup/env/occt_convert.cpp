// Benchmark-only STEP -> GLB / STL converter on Open CASCADE 7.8, and a generator of
// analytic STEP fixtures. Prints one JSON object with stage timings and coverage counts.
//
//   occt_convert fixtures <out-dir>
//   occt_convert convert <in.step> <out.glb|out.stl> <linear-deflection-mm> <angular-deflection-deg>

#include <BRepAlgoAPI_Cut.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <BRepGProp.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRepPrimAPI_MakeBox.hxx>
#include <BRepPrimAPI_MakeCylinder.hxx>
#include <BRepPrimAPI_MakeSphere.hxx>
#include <BRepPrimAPI_MakeTorus.hxx>
#include <BRep_Builder.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <GProp_GProps.hxx>
#include <Interface_Static.hxx>
#include <Message.hxx>
#include <Message_PrinterOStream.hxx>
#include <Poly_Triangulation.hxx>
#include <RWGltf_CafWriter.hxx>
#include <STEPCAFControl_Reader.hxx>
#include <STEPCAFControl_Writer.hxx>
#include <StlAPI_Writer.hxx>
#include <TColStd_IndexedDataMapOfStringString.hxx>
#include <TDataStd_Name.hxx>
#include <TDocStd_Document.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Compound.hxx>
#include <XCAFApp_Application.hxx>
#include <XCAFDoc_ColorTool.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <gp_Ax1.hxx>
#include <gp_Ax2.hxx>
#include <gp_Trsf.hxx>

#include <chrono>
#include <cmath>
#include <iostream>
#include <string>

namespace {

using Clock = std::chrono::steady_clock;

double since(Clock::time_point start) {
  return std::chrono::duration<double>(Clock::now() - start).count();
}

Handle(TDocStd_Document) newDocument() {
  Handle(TDocStd_Document) doc;
  XCAFApp_Application::GetApplication()->NewDocument("BinXCAF", doc);
  XCAFDoc_DocumentTool::SetLengthUnit(doc, 0.001);
  return doc;
}

int writeStep(const Handle(TDocStd_Document)& doc, const std::string& path) {
  STEPCAFControl_Writer writer;
  writer.SetColorMode(true);
  writer.SetNameMode(true);
  Interface_Static::SetCVal("write.step.unit", "MM");
  if (!writer.Transfer(doc, STEPControl_AsIs)) return 1;
  return writer.Write(path.c_str()) == IFSelect_RetDone ? 0 : 1;
}

int single(const TopoDS_Shape& shape, const char* name, const std::string& dir) {
  Handle(TDocStd_Document) doc = newDocument();
  auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
  TDF_Label label = shapes->AddShape(shape, false);
  TDataStd_Name::Set(label, name);
  return writeStep(doc, dir + "/" + name + ".step");
}

TopoDS_Shape moved(const TopoDS_Shape& shape, double x, double y, double z) {
  gp_Trsf t;
  t.SetTranslation(gp_Vec(x, y, z));
  return BRepBuilderAPI_Transform(shape, t, true).Shape();
}

int assembly(const std::string& dir) {
  Handle(TDocStd_Document) doc = newDocument();
  auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
  auto colors = XCAFDoc_DocumentTool::ColorTool(doc->Main());

  TDF_Label root = shapes->NewShape();
  TDataStd_Name::Set(root, "Cabinet");
  auto part = [&](const char* name, const TopoDS_Shape& shape, double r, double g, double b) {
    TDF_Label label = shapes->AddShape(shape, false);
    TDataStd_Name::Set(label, name);
    colors->SetColor(label, Quantity_Color(r, g, b, Quantity_TOC_sRGB), XCAFDoc_ColorSurf);
    return label;
  };
  auto place = [&](TDF_Label definition, const char* name, double x, double y, double z) {
    gp_Trsf t;
    t.SetTranslation(gp_Vec(x, y, z));
    TDF_Label instance = shapes->AddComponent(root, definition, TopLoc_Location(t));
    TDataStd_Name::Set(instance, name);
  };

  TDF_Label carcass = part("Carcass", BRepPrimAPI_MakeBox(600, 400, 700).Shape(), 0.8, 0.6, 0.4);
  TDF_Label door = part("Door", BRepPrimAPI_MakeBox(296, 18, 696).Shape(), 0.1, 0.3, 0.8);
  TDF_Label knob = part("Knob", BRepPrimAPI_MakeCylinder(12, 25).Shape(), 0.9, 0.1, 0.1);
  place(carcass, "Carcass_1", 0, 0, 0);
  place(door, "Door_Left", 2, -18, 2);
  place(door, "Door_Right", 302, -18, 2);
  place(knob, "Knob_Left", 270, -43, 350);
  place(knob, "Knob_Right", 330, -43, 350);
  shapes->UpdateAssemblies();
  return writeStep(doc, dir + "/assembly-cabinet.step");
}

int fixtures(const std::string& dir) {
  int failed = 0;
  failed += single(BRepPrimAPI_MakeBox(400, 300, 200).Shape(), "box-400x300x200", dir);
  failed += single(BRepPrimAPI_MakeCylinder(100, 400).Shape(), "cylinder-r100-h400", dir);
  failed += single(BRepPrimAPI_MakeSphere(150).Shape(), "sphere-r150", dir);
  failed += single(BRepPrimAPI_MakeTorus(200, 50).Shape(), "torus-R200-r50", dir);

  TopoDS_Shape plate = BRepPrimAPI_MakeBox(400, 300, 20).Shape();
  gp_Ax2 axis(gp_Pnt(200, 150, -10), gp_Dir(0, 0, 1));
  TopoDS_Shape drill = BRepPrimAPI_MakeCylinder(axis, 60, 40).Shape();
  failed += single(BRepAlgoAPI_Cut(plate, drill).Shape(), "plate-400x300x20-hole-r60", dir);

  TopoDS_Shape block = BRepPrimAPI_MakeBox(400, 300, 200).Shape();
  BRepFilletAPI_MakeFillet fillet(block);
  TopTools_IndexedMapOfShape edges;
  TopExp::MapShapes(block, TopAbs_EDGE, edges);
  for (int i = 1; i <= edges.Extent(); ++i) fillet.Add(30, TopoDS::Edge(edges(i)));
  failed += single(fillet.Shape(), "fillet-400x300x200-r30", dir);

  failed += assembly(dir);

  // 12 x 12 drilled plates as one compound: a "large assembly" load case.
  TopoDS_Compound grid;
  BRep_Builder builder;
  builder.MakeCompound(grid);
  TopoDS_Shape cut = BRepAlgoAPI_Cut(plate, drill).Shape();
  for (int i = 0; i < 12; ++i)
    for (int j = 0; j < 12; ++j) builder.Add(grid, moved(cut, i * 450.0, j * 350.0, 0));
  failed += single(grid, "grid-144-drilled-plates", dir);

  std::cout << "{\"ok\":" << (failed ? "false" : "true") << ",\"failed\":" << failed << "}\n";
  return failed ? 1 : 0;
}

bool endsWith(const std::string& s, const std::string& suffix) {
  return s.size() >= suffix.size() && s.compare(s.size() - suffix.size(), suffix.size(), suffix) == 0;
}

int convert(const std::string& input, const std::string& output, double linear, double angularDeg) {
  auto total = Clock::now();
  auto t = Clock::now();
  Handle(TDocStd_Document) doc = newDocument();
  STEPCAFControl_Reader reader;
  reader.SetColorMode(true);
  reader.SetNameMode(true);
  reader.SetLayerMode(true);
  Interface_Static::SetCVal("xstep.cascade.unit", "MM");
  if (reader.ReadFile(input.c_str()) != IFSelect_RetDone) {
    std::cout << "{\"ok\":false,\"error\":\"read failed\"}\n";
    return 1;
  }
  double parse = since(t);

  t = Clock::now();
  if (!reader.Transfer(doc)) {
    std::cout << "{\"ok\":false,\"error\":\"transfer failed\"}\n";
    return 1;
  }
  double transfer = since(t);

  auto shapes = XCAFDoc_DocumentTool::ShapeTool(doc->Main());
  TDF_LabelSequence roots;
  shapes->GetFreeShapes(roots);
  TopoDS_Compound all;
  BRep_Builder builder;
  builder.MakeCompound(all);
  for (int i = 1; i <= roots.Length(); ++i) builder.Add(all, shapes->GetShape(roots.Value(i)));

  t = Clock::now();
  BRepMesh_IncrementalMesh mesher(all, linear, false, angularDeg * M_PI / 180.0, false);
  double tessellate = since(t);

  int solids = 0, faces = 0, facesWithoutMesh = 0;
  long long triangles = 0;
  for (TopExp_Explorer e(all, TopAbs_SOLID); e.More(); e.Next()) ++solids;
  for (TopExp_Explorer e(all, TopAbs_FACE); e.More(); e.Next()) {
    ++faces;
    TopLoc_Location location;
    auto mesh = BRep_Tool::Triangulation(TopoDS::Face(e.Current()), location);
    if (mesh.IsNull() || mesh->NbTriangles() == 0)
      ++facesWithoutMesh;
    else
      triangles += mesh->NbTriangles();
  }

  t = Clock::now();
  bool written = false;
  if (triangles > 0) {
    if (endsWith(output, ".stl")) {
      StlAPI_Writer writer;
      writer.ASCIIMode() = false;
      written = writer.Write(all, output.c_str());
    } else {
      RWGltf_CafWriter writer(output.c_str(), true);
      writer.ChangeCoordinateSystemConverter().SetInputLengthUnit(0.001);
      writer.ChangeCoordinateSystemConverter().SetInputCoordinateSystem(RWMesh_CoordinateSystem_Zup);
      writer.SetMergeFaces(true);
      TColStd_IndexedDataMapOfStringString info;
      written = writer.Perform(doc, info, Message_ProgressRange());
    }
  }
  double write = since(t);
  double totalSeconds = since(total);

  t = Clock::now();
  bool valid = BRepCheck_Analyzer(all).IsValid();
  GProp_GProps props;
  double volume = 0;
  if (solids > 0) {
    BRepGProp::VolumeProperties(all, props);
    volume = props.Mass();
  }
  Bnd_Box box;
  BRepBndLib::AddOptimal(all, box, false, false);
  double x0 = 0, y0 = 0, z0 = 0, x1 = 0, y1 = 0, z1 = 0;
  if (!box.IsVoid()) box.Get(x0, y0, z0, x1, y1, z1);
  double inspect = since(t);

  std::cout.precision(12);
  std::cout << "{\"ok\":" << (written ? "true" : "false") << ",\"parse_s\":" << parse
            << ",\"transfer_s\":" << transfer << ",\"tessellate_s\":" << tessellate
            << ",\"export_s\":" << write << ",\"convert_s\":" << totalSeconds
            << ",\"inspect_s\":" << inspect << ",\"solids\":" << solids << ",\"faces\":" << faces
            << ",\"faces_without_mesh\":" << facesWithoutMesh << ",\"triangles\":" << triangles
            << ",\"brep_valid\":" << (valid ? "true" : "false") << ",\"brep_volume_mm3\":" << volume
            << ",\"brep_bounds_mm\":[[" << x0 << "," << y0 << "," << z0 << "],[" << x1 << "," << y1
            << "," << z1 << "]]}\n";
  return written ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
  // OCCT logs to stdout by default; stdout is reserved for the JSON result.
  Message::DefaultMessenger()->ChangePrinters().Clear();
  Message::DefaultMessenger()->AddPrinter(new Message_PrinterOStream("/dev/stderr", false));
  try {
    if (argc == 3 && std::string(argv[1]) == "fixtures") return fixtures(argv[2]);
    if (argc == 6 && std::string(argv[1]) == "convert")
      return convert(argv[2], argv[3], std::stod(argv[4]), std::stod(argv[5]));
  } catch (const Standard_Failure& e) {
    std::cout << "{\"ok\":false,\"error\":\"occt exception\"}\n";
    std::cerr << e.GetMessageString() << "\n";
    return 1;
  }
  std::cerr << "usage: occt_convert fixtures <dir> | convert <in.step> <out.glb|out.stl> <lin-mm> <ang-deg>\n";
  return 2;
}
