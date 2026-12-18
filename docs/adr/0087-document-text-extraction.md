# ADR 0087：file_read 提取文档文本（PDF/Office/notebook）

日期：2026-12-08
状态：接受

## 背景

`file_read` 只认文本与四种图片。PDF、Office 文档（.docx/.xlsx/.pptx）和 Jupyter notebook（.ipynb）是工作区里最常见的信息载体，agent 今天只能拿到字节或退回 shell 拼装提取命令——设计评审列为 P2-⑤。

## 决策

1. **核心内提取，复用 `file_read`**：新模块 `documents::extract(path)` 在 `read()` 中排在图片分支之后、文本 `load` 之前。按扩展名认领：`.ipynb`、`.pdf`、`.docx`、`.xlsx`、`.pptx`；其他扩展依旧走文本读取。
2. **提取即只读**：提取文本不是文件本身——返回头为 `[path — kind, extracted text]`，**不带 TAG**，因而无法锚定 `file_edit` 把文本写回二进制。行号、分页窗口（`start_line`/`line_count`）与文本文件完全一致。
3. **各格式提取路径**：
   - `.ipynb`：解析 JSON，逐 cell 输出 `=== cell N (type) ===` + source + 输出文本（`data["text/plain"]`），富媒体列为 `[output omitted: image/png]`。
   - `.pdf`：`pdf-extract`（lopdf 系）；提不出文本时如实说"可能是扫描件或加密"而非空串。
   - `.docx/.pptx/.xlsx`：OOXML 都是 zip+XML。用手写 `xml_text`（约 50 行的标签流解析，非完整 XML 解析器）取 `<w:t>`/`<a:t>`/`<t>` 文本，段落/行结束变换行；xlsx 额外解 `xl/sharedStrings.xml` 共享字符串池，逐 sheet 输出 `ref\tvalue` 行。
4. **依赖**：`pdf-extract = "=0.12.1"`；`zip = "=7.0.0"` 关默认特性只留 `deflate-flate2`（不引入加密/aes 等重特性）。依旧全钉版本。

## 没有做的

- 完整 XML 解析器：OOXML 只需要标签流；手写解析器不做命名空间/DTD，行为与"取文本"目标一致且零依赖。遇到命名空间前缀怪异的文件会漏文本——如实返回提不到，不假装成功。
- 旧二进制格式（.doc/.xls/.ppt）、RTF、OFD：不做。
- xlsx 公式/数字格式化、pptx 演讲者备注、docx 表格结构：只做文本，保结构到"段落/单元格"粒度为止。
- 图片型 PDF 的 OCR：如实报"无可提取文本"。

## 影响

- 提取在核心进程内、受 `MAX_FILE_BYTES`（64 MB）上限约束；结果走 `MAX_READ_BYTES` 分页，与文本文件同规则。
- `file_read` 的工具描述更新为声明可读这些格式；无新工具、无新 action、无审批面变化。
