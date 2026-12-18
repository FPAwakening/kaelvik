# 0098. 旧版 Office 与扫描件 PDF

## 状态

已接受。

## 背景

`file_read` 已能抽 OOXML（.docx/.xlsx/.pptx）与 PDF 文本层的文字，但两类常见文件仍读不了：OLE2 复合二进制格式的旧版 Office（.doc/.xls/.ppt），和没有文本层的扫描件 PDF。

## 决定

1. **旧版 Office 用 `cfb` 开容器，三种格式各自手写提取**——延续 OOXML 手写解析的既有风格，不引格式全家桶：
   - `.doc`：FIB 选 1Table/0Table，读 CLX piece table，按 piece 的 compressed 位分 cp1252/UTF-16 取文；
   - `.xls`：BIFF8 记录流——BOUNDSHEET 给表名，SST 共享串（正确处理 CONTINUE 边界的新 option 字节），LABELSST/NUMBER/RK/MULRK/BOOLERR/LABEL 出 `A1\t值` 行，与 xlsx 输出同形；
   - `.ppt`：记录树里取 TextCharsAtom/TextBytesAtom/CString。
2. **扫描件 PDF 走视觉，不接 OCR 引擎**。文本层为空时用 lopdf（pdf-extract 的后端，pin 同版不增依赖树）抽各页 DCTDecode（JPEG）内嵌图，按页序作图片附件回给模型自己读——上限 8 页、每页 5 MB。JBIG2/fax 等其余编码不动，照旧报"无文本层"。
3. **`extract` 返回 `Extracted{text, kind, images}`**；`file_read` 把图片挂进 `ToolOutput.images`，与 image 直读同通道。

## 没有做的 / 已知限制

- 真 OCR 引擎（tesseract 之类）不引入：视觉模型即识别器，且核心不拉外部进程依赖；模型没标"能看图"时宿主侧照旧不下发图片。
- .doc 的域代码/嵌套表、.xls 的公式串结果、.ppt 的备注页等边角只保证不 panic，文本可能不全。
- 只认 DCTDecode 的扫描页；JBIG2 编码的扫描件仍报无文本层。

## 验证

- `documents::ole` 单测：cfb 合成的真 OLE 文件各验 .doc/.xls/.ppt 提取；SST 跨 CONTINUE 的 option 字节有专项；rk/A1 列名单测。
- core 245/245，Windows/macOS/Linux 三平台 clippy 净，`pnpm check` 绿，e2e 全量。

## 影响

- `documents.rs` 拆为 `documents/mod.rs` + `ole.rs` + `scanned.rs`；`file_read` 描述更新。
- 新依赖：`cfb = "=0.12.1"`、`lopdf = "=0.42.0"`（已在依赖树中，仅提为直接依赖）。
