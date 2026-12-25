# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Unit tests for multi-view AST-boundary FIM slicing and quadruple hybrid document isolation."""

import sys
import unittest
from pathlib import Path

import numpy as np

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

import orvlet_sequence_packing as packing  # noqa: E402

PYTHON_SAMPLE = '''# Module header comment with unbalanced brace in text: {
class SlidingCache:
    """Docstring with tricky delimiters: { [ ("""

    def __init__(self, capacity: int) -> None:
        self.capacity = max(1, capacity)
        self.items: dict[str, int] = {}

    def record(self, key: str, value: int) -> int:
        if key in self.items:
            del self.items[key]
        elif len(self.items) >= self.capacity:
            oldest = next(iter(self.items))
            del self.items[oldest]
        self.items[key] = value
        return len(self.items)
'''

TYPESCRIPT_SAMPLE = '''// Header comment with { unbalanced brace
export interface BudgetWindow {
  readonly limit: number;
  readonly used: number;
}

export function evaluateWindow(win: BudgetWindow, delta: number): { allowed: boolean; remaining: number } {
  const label = `window(${win.used}/${win.limit}) {check}`;
  if (delta <= 0) {
    return { allowed: true, remaining: win.limit - win.used };
  }
  const projected = win.used + delta;
  if (projected > win.limit) {
    const deficit = projected - win.limit;
    return { allowed: false, remaining: -deficit };
  }
  return { allowed: true, remaining: win.limit - projected + (label.length * 0) };
}
'''

SWIFT_SAMPLE = '''/* Outer comment /* nested Swift comment with { */ still comment */
public struct TokenRing {
    public let capacity: Int
    private var values: [Int] = []

    public mutating func push(_ item: Int) -> Int {
        let tag = "item=\\(item) {ok}"
        if values.count >= capacity {
            values.removeFirst()
        } else if item < 0 {
            values.append(0)
            return values.count + (tag.count * 0)
        }
        values.append(item)
        return values.count
    }
}
'''


class MultiViewAstFimTests(unittest.TestCase):
    def test_multi_view_ast_fim_zero_shear_across_python_typescript_and_swift(self):
        samples = [
            ("python", PYTHON_SAMPLE, ("auto", "stdlib_ast")),
            ("typescript", TYPESCRIPT_SAMPLE, ("auto", "fallback")),
            ("swift", SWIFT_SAMPLE, ("auto", "fallback")),
        ]
        for lang, source, backends in samples:
            for backend in backends:
                slices = packing.extract_ast_fim_slices(source, language=lang, backend=backend)
                self.assertGreater(len(slices), 0, f"expected FIM slices for {lang} ({backend})")
                views_seen = {s.view for s in slices}
                self.assertEqual(
                    views_seen,
                    {"single_line", "statement", "block_body"},
                    f"expected all 3 views for {lang} ({backend}), got {views_seen}",
                )
                stats = packing.compute_fim_shear_rate(slices, language=lang)
                self.assertEqual(stats["sheared"], 0, f"expected 0% brace shear for {lang} ({backend}): {stats}")
                self.assertEqual(stats["shearRate"], 0.0)
                self.assertEqual(stats["byteExact"], len(slices))
                for item in slices:
                    self.assertEqual(item.prefix + item.middle + item.suffix, source)
                    self.assertEqual(
                        item.prefix.encode("utf-8") + item.middle.encode("utf-8") + item.suffix.encode("utf-8"),
                        source.encode("utf-8"),
                    )

    def test_naive_midpoint_cuts_negative_control_exhibits_brace_shearing(self):
        naive_ts = packing.naive_midpoint_fim_slices(TYPESCRIPT_SAMPLE, language="typescript", num_cuts=6, span_fraction=0.25)
        naive_swift = packing.naive_midpoint_fim_slices(SWIFT_SAMPLE, language="swift", num_cuts=6, span_fraction=0.25)
        ts_stats = packing.compute_fim_shear_rate(naive_ts, language="typescript")
        swift_stats = packing.compute_fim_shear_rate(naive_swift, language="swift")
        self.assertGreater(ts_stats["shearRate"], 0.0, "naive midpoint cuts on nested TS must exhibit brace shearing")
        self.assertGreater(swift_stats["shearRate"], 0.0, "naive midpoint cuts on nested Swift must exhibit brace shearing")


class QuadrupleHybridIsolationTests(unittest.TestCase):
    def test_masks_rope_positions_and_mtp_supervision_reset_cleanly_at_every_doc_boundary(self):
        # Doc 0: positions 0..2 (len 3), Doc 1: positions 3..6 (len 4), Doc 2: positions 7..8 (len 2), Pad: 9
        doc_ids = np.array([[0, 0, 0, 1, 1, 1, 1, 2, 2, -1]], dtype=np.int32)
        masks = packing.build_hybrid_isolation_masks(doc_ids, chunk_size=4, mtp_heads=2)

        # (a) conv1d reset mask
        self.assertEqual(masks.reset_conv[0].tolist(), [True, False, False, True, False, False, False, True, False, True])

        # (b) chunk boundaries: chunk 0 = [0, 0, 0, 1] (mid-chunk split!), chunk 1 = [1, 1, 1, 2], chunk 2 = [2, -1, -1, -1]
        self.assertEqual(masks.chunk_doc_reset.inter_chunk_reset[0].tolist(), [True, False, False])
        # In chunk 0 ([0,0,0,1]), only index 3 belongs to end-of-chunk doc 1 -> doc 0 state never survives out of chunk 0!
        self.assertEqual(masks.chunk_doc_reset.chunk_state_survival[0, 0].tolist(), [False, False, False, True])
        self.assertFalse(bool(masks.chunk_doc_reset.intra_chunk_mask[0, 0, 3, 2]))

        # (c) block-diagonal causal attention mask
        self.assertTrue(bool(masks.attention_mask[0, 0, 2, 0]))
        self.assertFalse(bool(masks.attention_mask[0, 0, 3, 2]))
        self.assertFalse(bool(masks.attention_mask[0, 0, 9, 9]), "padding has no self-attention")

        # (d) per-document RoPE position IDs & MTP supervision mask
        self.assertEqual(masks.position_ids[0].tolist(), [0, 1, 2, 0, 1, 2, 3, 0, 1, 0])
        # k=0 predicts t+1: valid at 0,1 (not 2!), 3,4,5 (not 6!), 7 (not 8, 9!)
        self.assertEqual(masks.mtp_valid[0, :, 0].tolist(), [True, True, False, True, True, True, False, True, False, False])
        # k=1 predicts t+2: valid at 0 (not 1,2!), 3,4 (not 5,6!), none in doc 2 (len 2)
        self.assertEqual(masks.mtp_valid[0, :, 1].tolist(), [True, False, False, True, True, False, False, False, False, False])

    def test_mutating_doc1_produces_exact_zero_numerical_change_in_doc2_across_all_four_mechanisms(self):
        rng = np.random.default_rng(9001)
        # Doc 0 spans indices 0..4 (crosses chunk_size=4 boundary into chunk 1!), Doc 1 spans indices 5..10
        doc_ids = np.array([[0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]], dtype=np.int32)
        doc2_slice = slice(5, 11)
        batch, seq_len, heads, dim, channels = 1, 11, 2, 4, 6

        masks_a = packing.build_hybrid_isolation_masks(doc_ids, chunk_size=4, mtp_heads=3)

        # Baseline activations
        x_a = rng.normal(size=(batch, seq_len, channels)).astype(np.float64)
        conv_w = rng.normal(size=(channels, 4)).astype(np.float64)
        conv_b = rng.normal(size=(channels,)).astype(np.float64)

        q_a = rng.normal(size=(batch, seq_len, heads, dim)).astype(np.float64)
        k_a = rng.normal(size=(batch, seq_len, heads, dim)).astype(np.float64)
        v_a = rng.normal(size=(batch, seq_len, heads, dim)).astype(np.float64)
        ld_a = -np.abs(rng.normal(0.2, 0.1, size=(batch, seq_len, heads)).astype(np.float64))

        # Heavily mutate EVERY token in Doc 0 (indices 0..4) by +/- 1e4!
        x_b = x_a.copy()
        x_b[:, :5, :] = rng.normal(0.0, 1e4, size=(batch, 5, channels))
        q_b, k_b, v_b, ld_b = q_a.copy(), k_a.copy(), v_a.copy(), ld_a.copy()
        q_b[:, :5] = rng.normal(0.0, 1e4, size=(batch, 5, heads, dim))
        k_b[:, :5] = rng.normal(0.0, 1e4, size=(batch, 5, heads, dim))
        v_b[:, :5] = rng.normal(0.0, 1e4, size=(batch, 5, heads, dim))
        ld_b[:, :5] = -np.abs(rng.normal(50.0, 10.0, size=(batch, 5, heads)))

        # 1. Causal 4-tap conv1d isolation (NumPy & MLX)
        conv_out_a = packing.isolated_causal_conv1d(x_a, conv_w, bias=conv_b, doc_ids=doc_ids, reset_conv=masks_a.reset_conv)
        conv_out_b = packing.isolated_causal_conv1d(x_b, conv_w, bias=conv_b, doc_ids=doc_ids, reset_conv=masks_a.reset_conv)
        self.assertEqual(float(np.max(np.abs(conv_out_a[:, doc2_slice] - conv_out_b[:, doc2_slice]))), 0.0)

        try:
            import mlx.core as mx

            conv_mx_a = packing.isolated_causal_conv1d(
                mx.array(x_a.astype(np.float32)),
                mx.array(conv_w.astype(np.float32)),
                bias=mx.array(conv_b.astype(np.float32)),
                doc_ids=doc_ids,
                reset_conv=masks_a.reset_conv,
            )
            conv_mx_b = packing.isolated_causal_conv1d(
                mx.array(x_b.astype(np.float32)),
                mx.array(conv_w.astype(np.float32)),
                bias=mx.array(conv_b.astype(np.float32)),
                doc_ids=doc_ids,
                reset_conv=masks_a.reset_conv,
            )
            mx.eval(conv_mx_a, conv_mx_b)
            self.assertEqual(float(np.max(np.abs(np.array(conv_mx_a)[:, doc2_slice] - np.array(conv_mx_b)[:, doc2_slice]))), 0.0)
        except ImportError:
            pass

        # 2. Intra-chunk & inter-chunk recurrent state isolation (with mid-chunk boundary at index 5 in chunk 1!)
        rec_out_a, rec_state_a = packing.isolated_chunked_linear_recurrence(q_a, k_a, v_a, ld_a, masks_a, chunk_size=4)
        rec_out_b, rec_state_b = packing.isolated_chunked_linear_recurrence(q_b, k_b, v_b, ld_b, masks_a, chunk_size=4)
        self.assertEqual(float(np.max(np.abs(rec_out_a[:, doc2_slice] - rec_out_b[:, doc2_slice]))), 0.0)
        self.assertEqual(float(np.max(np.abs(rec_state_a - rec_state_b))), 0.0)

        # Also verify exact match against standalone unpacked Doc 2 run!
        solo_out, solo_state = packing.isolated_chunked_linear_recurrence(
            q_a[:, doc2_slice],
            k_a[:, doc2_slice],
            v_a[:, doc2_slice],
            ld_a[:, doc2_slice],
            np.zeros((1, 6), dtype=np.int32),
            chunk_size=4,
        )
        np.testing.assert_allclose(rec_out_a[:, doc2_slice], solo_out, atol=1e-12, rtol=1e-12)
        np.testing.assert_allclose(rec_state_a, solo_state, atol=1e-12, rtol=1e-12)

        # 3. Block-diagonal causal attention + per-document RoPE isolation
        attn_out_a = packing.isolated_scaled_dot_product_attention(q_a, k_a, v_a, masks_a)
        attn_out_b = packing.isolated_scaled_dot_product_attention(q_b, k_b, v_b, masks_a)
        self.assertEqual(float(np.max(np.abs(attn_out_a[:, doc2_slice] - attn_out_b[:, doc2_slice]))), 0.0)

        solo_attn = packing.isolated_scaled_dot_product_attention(
            q_a[:, doc2_slice], k_a[:, doc2_slice], v_a[:, doc2_slice], np.zeros((1, 6), dtype=np.int32)
        )
        np.testing.assert_allclose(attn_out_a[:, doc2_slice], solo_attn, atol=1e-12, rtol=1e-12)

        # 4. Per-doc RoPE positions and MTP loss mask invariance under Doc 1 length/id changes
        longer_doc1_ids = np.array([[0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]], dtype=np.int32)
        masks_shifted = packing.build_hybrid_isolation_masks(longer_doc1_ids, chunk_size=4, mtp_heads=3)
        self.assertEqual(
            float(np.max(np.abs(masks_a.position_ids[:, doc2_slice] - masks_shifted.position_ids[:, 7:13]))),
            0.0,
        )
        self.assertEqual(
            float(np.max(np.abs(masks_a.mtp_valid[:, doc2_slice].astype(np.float64) - masks_shifted.mtp_valid[:, 7:13].astype(np.float64)))),
            0.0,
        )

    def test_pack_hybrid_batch_emits_all_four_isolation_artifacts(self):
        packed = packing.pack_examples([([10, 11, 12, 13], 1), ([20, 21, 22], 1)], max_sequence_length=16, minimum_packs=1)
        tokens, targets, doc_ids, isolation = packing.pack_hybrid_batch(
            packed, batch_size=1, max_seq_length=16, chunk_size=4, mtp_heads=2
        )
        self.assertEqual(tokens.shape[0], 1)
        self.assertEqual(targets.shape[1], isolation.doc_ids.shape[1])
        self.assertEqual(isolation.mtp_valid.shape[-1], 2)
        # First 4 tokens are doc 0, next 3 tokens are doc 1 -> input doc_ids[:, :-1] has 4 of doc 0, 3 of doc 1 (since width padded to 32 or max_seq_length=16)
        self.assertEqual(isolation.position_ids[0, :7].tolist(), [0, 1, 2, 3, 0, 1, 2])


class BipartiteFimCellMatchingTests(unittest.TestCase):
    def test_hopcroft_karp_hits_100_percent_where_sequential_assignment_drops_below_100_and_fails_closed(self):
        sources = ("corpus-a", "corpus-b")
        views = ("block_body", "inner_loop", "single_line", "statement")
        modes = ("psm", "spm")
        per_cell = 8  # 2 * 4 * 2 * 8 = 128 cells

        rows = []
        seq = 0
        for source in sources:
            # 16 versatile rows supporting scarce block_body + common views
            for _ in range(16):
                rows.append(
                    packing.FimEvalCandidateRow(
                        id=f"{source}-r{seq:03d}",
                        source=source,
                        views=("block_body", "inner_loop", "single_line", "statement"),
                        modes=modes,
                    )
                )
                seq += 1
            # 48 common-only rows lacking scarce block_body
            for _ in range(48):
                rows.append(
                    packing.FimEvalCandidateRow(
                        id=f"{source}-r{seq:03d}",
                        source=source,
                        views=("inner_loop", "single_line", "statement"),
                        modes=modes,
                    )
                )
                seq += 1

        # Sequential greedy baseline iterating common views first starves scarce block_body (< 100%)
        greedy_used = set()
        greedy_filled = 0
        for source in sources:
            for view in ("inner_loop", "single_line", "statement", "block_body"):
                for _mode in modes:
                    for _slot in range(per_cell):
                        picked = next(
                            (r for r in rows if r.id not in greedy_used and r.source == source and view in r.views),
                            None,
                        )
                        if picked is not None:
                            greedy_used.add(picked.id)
                            greedy_filled += 1
        self.assertLess(greedy_filled, 128)

        # Deterministic Hopcroft-Karp bipartite matching fills 128/128 (100%) with distinct rows
        res_a = packing.match_fim_eval_cells(rows, sources, views, modes, per_cell=per_cell)
        res_b = packing.match_fim_eval_cells(list(reversed(rows)), sources, views, modes, per_cell=per_cell)
        self.assertTrue(res_a.complete)
        self.assertEqual(res_a.matched_slots, 128)
        self.assertEqual(res_a.total_slots, 128)
        self.assertEqual(res_a.coverage, 1.0)
        self.assertEqual(len({a.row_id for a in res_a.assignments}), 128)
        self.assertEqual(res_a.assignments, res_b.assignments)

        # Missing a scarce row fails closed with exact cell name
        missing_one = [r for r in rows if r.id != "corpus-a-r000"]
        with self.assertRaises(ValueError) as raised:
            packing.match_fim_eval_cells(missing_one, sources, views, modes, per_cell=per_cell)
        self.assertIn("failed closed", str(raised.exception))
        self.assertIn("corpus-a, block_body", str(raised.exception))

        diag = packing.match_fim_eval_cells(missing_one, sources, views, modes, per_cell=per_cell, fail_closed=False)
        self.assertFalse(diag.complete)
        self.assertEqual(diag.matched_slots, 127)
        self.assertTrue(any(c.source == "corpus-a" and c.view == "block_body" and c.deficit == 1 for c in diag.unfilled_cells))


if __name__ == "__main__":
    unittest.main()
