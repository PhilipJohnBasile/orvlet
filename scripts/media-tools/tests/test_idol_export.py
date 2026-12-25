"""The reference tool exports an upright 3DGS file without loading any model weights."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("media_tool", Path(__file__).resolve().parents[1] / "orvlet_media_tool.py")
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


class TestIdolExport(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec("plyfile"), "needs the local idol environment")
    def test_azimuth_and_orientation(self):
        import numpy as np
        from plyfile import PlyData, PlyElement

        names = "x y z nx ny nz rot_0 rot_1 rot_2 rot_3 opacity scale_0 f_dc_0".split()
        points = np.array([(1, -2, 3, 0, -1, 0, 0.5, -0.5, 0.5, -0.5, 4, -5, 6)],
                          dtype=[(name, "f4") for name in names])

        class Prediction:
            def save_ply(self, path):
                PlyData([PlyElement.describe(points, "vertex")]).write(path)

        with tempfile.TemporaryDirectory() as root:
            out = Path(root) / "object.ply"
            tool.save_idol_ply(Prediction(), str(out))
            actual = PlyData.read(str(out))["vertex"].data[0]
            self.assertEqual(tuple(actual), (1, 2, -3, 0, 1, 0, 0.5, 0.5, 0.5, 0.5, 4, -5, 6))
            self.assertEqual(list(Path(root).iterdir()), [out])

    def test_no_ip_during_inference(self):
        result = subprocess.run([sys.executable, "-I", "-c",
                                 "import runpy, socket, sys; runpy.run_path(sys.argv[1])['isolate_idol'](); "
                                 "socket.socket().connect(('127.0.0.1', 1))", SPEC.origin],
                                text=True, capture_output=True, timeout=10, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("model3d runs offline", result.stderr)

    def test_requires_one_decodable_image(self):
        with tempfile.TemporaryDirectory() as root:
            invalid = Path(root) / "broken.png"
            invalid.write_bytes(b"not an image")
            for paths in ([], [str(invalid)], [str(invalid)] * 2):
                with self.assertRaisesRegex(tool.ToolError, "one readable"):
                    tool.idol_image(paths)


if __name__ == "__main__":
    unittest.main()
