# Builds decoder_model_merged_int8.onnx (see src-tauri/src/nllb.rs) from Xenova/nllb-200-distilled-600M
# onnx/decoder_model_merged_quantized.onnx. Needs: pip install onnx. Usage: python patch_nllb_lmhead.py in.onnx out.onnx
# Replaces DequantizeLinear(shared weight) -> MatMul(lm_head) with one int8 DynamicQuantizeMatMul,
# so the 256k x 1024 weight is not turned back into floats on every decoding step.
import onnx, sys
from onnx import helper
src, dst = sys.argv[1], sys.argv[2]
m = onnx.load(src)
count = 0
def patch(g):
    global count
    nodes = list(g.node)
    dq = {n.output[0]: n for n in nodes if n.op_type == 'DequantizeLinear' and n.output[0] == 'model.shared.weight_transposed'}
    for n in nodes:
        for a in n.attribute:
            if a.type == onnx.AttributeProto.GRAPH: patch(a.g)
    for mm in [n for n in nodes if n.op_type == 'MatMul' and n.input[1] in dq]:
        d = dq[mm.input[1]]
        new = helper.make_node('DynamicQuantizeMatMul', [mm.input[0], d.input[0], d.input[1], d.input[2]], list(mm.output), name=mm.name + '_int8', domain='com.microsoft')
        i = list(g.node).index(mm)
        g.node.remove(mm); g.node.insert(i, new)
        g.node.remove(d)
        count += 1
patch(m.graph)
if not any(o.domain == 'com.microsoft' for o in m.opset_import):
    m.opset_import.append(helper.make_opsetid('com.microsoft', 1))
print('patched', count)
onnx.save(m, dst)
