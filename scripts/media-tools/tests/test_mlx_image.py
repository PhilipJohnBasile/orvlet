# Run: python3 -I scripts/media-tools/tests/test_mlx_image.py   (numpy for the PNG test)
import importlib.util, os, struct, tempfile, unittest, zlib

SPEC = importlib.util.spec_from_file_location("tool", os.path.join(os.path.dirname(__file__), "..", "orvlet_mlx_image.py"))
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


class Tests(unittest.TestCase):
    def test_rope_scaling_modes(self):
        self.assertEqual(tool.rope_text_positions(500, 1024, "linear"), (1.0, 1.0))
        self.assertEqual(tool.rope_text_positions(4096, 1024, "none"), (1.0, 1.0))
        pos, base = tool.rope_text_positions(2048, 1024, "linear")
        self.assertAlmostEqual(pos, 0.5)
        self.assertEqual(base, 1.0)
        pos, base = tool.rope_text_positions(2048, 1024, "ntk")
        self.assertEqual(pos, 1.0)
        self.assertGreater(base, 2.0)

    def test_png16_depth_and_values(self):
        import numpy as np

        image = np.zeros((2, 2, 3), dtype=np.float32)
        image[0, 0] = (1.0, 0.5, 0.0)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "x.png")
            tool.write_png16(path, image)
            raw = open(path, "rb").read()
        self.assertEqual(struct.unpack(">IIBB", raw[16:26]), (2, 2, 16, 2))
        data = zlib.decompress(raw[raw.index(b"IDAT") + 4 : raw.index(b"IEND") - 8])
        self.assertEqual(struct.unpack(">HHH", data[1:7]), (65535, 32768, 0))

    def test_setting_validation(self):
        with self.assertRaises(tool.ToolError):
            tool.setting({"settings": {"steps": 3.5}}, "steps", int, 4)
        self.assertEqual(tool.setting({}, "steps", int, 4), 4)


if __name__ == "__main__":
    unittest.main()
