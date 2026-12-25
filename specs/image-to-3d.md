# Single photo to textured 3D model (row 2528)

`orvlet model3d generate --image <png> --runner <exe> --detail low|medium|high --out <model.glb>` runs a local TRELLIS.2 /
Pixal3D class runner (for example the Metal build of `trellis-cli` from pixal3d.cpp, MIT) and keeps the result only if it is a
valid glTF 2.0 GLB with triangles. Mesh detail maps to the geometry resolution (low 512, medium 1024, high 1536). Export is the GLB
itself (PBR textures, readable by Blender and game engines); `model3d inspect <glb>` reports meshes, triangles, materials and
textures. Orvlet bundles and downloads no model; the photo never leaves this Mac. The runner contract is
`<exe> --image <png> --resolution <n> --seed <n> --out <glb>`.

Not provided: a desktop page, background removal inside Orvlet (use a PNG with alpha), multi-view input.
