import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";

describe("text and spreadsheet attachments", () => {
  let app;
  let model;
  let box;
  const choose = 'document.querySelector(".excerpt-select")';
  const use = 'document.querySelector(".excerpt-actions .primary")';
  const pane = 'document.querySelector(".excerpt pre")';
  const send = async () => {
    await app.click('document.querySelector(".composer .send-btn")');
    await app.settle();
    return lastOf(model.requests.at(-1)).text;
  };

  before(async () => {
    // Same size as a Windows log with an ASCII header and GBK punctuation.
    // The first match crosses a 512 KiB search boundary.
    const log = Buffer.alloc(10_589_255, "2026-12-19 22:33:29,397 INFO running\r\n");
    const fault = Buffer.from("b6a9b5a5a3acd2ecb3a3a3a1", "hex");
    fault.copy(log, 512 * 1024 - 1);
    fault.copy(log, log.length - fault.length);
    Buffer.from(" FATAL ").copy(log, log.length - fault.length - 7);
    box = sandbox({
      "windows.log": log,
      "2026-12-19.log":
        "first-only\n" +
        "abc\n".repeat(150_000) +
        `中间故障\ncredential: ghp_${"Kq34".repeat(9)}\n` +
        "xyz\n".repeat(150_000) +
        "last-only",
      "tiny.txt": "small whole file",
      "binary.dat": "bin\0data",
      "broken.xls": "bad\0sheet",
      "stock.xlsx": readFileSync(new URL("./fixtures/stock.xlsx", import.meta.url)),
      "large.xls":
        "<table>" +
        "<tr><td>进货清单</td></tr>".repeat(32_000) +
        "<tr><td>合计金额</td></tr></table>",
      "oversize.png": Buffer.alloc(5 * 1024 * 1024 + 1),
    });
    model = await startModel(() => ({ text: "收到" }));
    app = await launch(box, model);
    await app.open("会话");
    await app.say("检查附件");
  });
  after(async () => {
    await app?.close();
    await model?.close();
    box?.dispose();
  });

  it("accepts a dropped log, keeps its tail on cancel, and marks it as partial", async () => {
    await app.ev(`(() => {
      const data = new DataTransfer();
      data.items.add(new File(["old-only","abc\\n".repeat(100000),"new-only"],"drop.log"));
      document.querySelector(".composer").dispatchEvent(new DragEvent("drop", {dataTransfer:data,bubbles:true,cancelable:true}));
    })()`);
    await app.until(`${choose}?.textContent.includes("末尾")`);
    await app.click(choose);
    await app.until(`${pane}?.textContent.endsWith("new-only")`);
    await app.click('document.querySelector(".excerpt-pages button")');
    await app.until(`${pane}?.textContent.startsWith("old-only")`);
    await app.key("Escape");
    await app.until(`!${pane}`);
    const sent = await send();
    assert.match(sent, /Partial file: bytes/);
    assert.match(sent, /new-only/);
    assert.doesNotMatch(sent, /old-only/);
    assert.ok(sent.length < 35000);
  });

  it("locally searches a picked file and sends only the selected excerpt at 640x480", async () => {
    await app.chooseFile('.composer input[type="file"]', "2026-12-19.log");
    await app.until(`${choose}?.textContent.includes("末尾")`);
    await app.resize(640, 480);
    await app.click(choose);
    await app.until(`${pane}?.textContent.endsWith("last-only")`);
    await app.click('document.querySelector(".excerpt input")');
    await app.type("中间故障");
    await app.key("Enter");
    await app.until('document.querySelector(".excerpt mark")?.textContent === "中间故障"');
    assert.equal(await app.hitAt(use), "self");
    await app.click(use);
    await app.until(`!${pane} && ${choose}?.textContent.includes("片段")`);
    const sent = await send();
    assert.match(sent, /中间故障/);
    assert.match(sent, /credential:/);
    assert.doesNotMatch(sent, /Kq34/);
    assert.doesNotMatch(sent, /first-only|last-only/);
    assert.ok(sent.length < 35000);
  });

  it("keeps small files whole", async () => {
    await app.chooseFile('.composer input[type="file"]', "tiny.txt");
    await app.until('document.querySelector(".attach-ref")?.textContent.includes("tiny.txt")');
    assert.equal(await app.ev(`!!${choose}`), false);
    const sent = await send();
    assert.match(sent, /small whole file/);
    assert.doesNotMatch(sent, /Partial file/);
  });

  it("decodes a Windows log, switches encoding, searches Chinese and sends only the chosen page", async () => {
    const codec = 'document.querySelector(".excerpt select")';
    await app.resize(640, 480);
    await app.chooseFile('.composer input[type="file"]', "windows.log");
    await app.until(`${choose}?.textContent.includes("末尾")`);
    await app.click(choose);
    await app.until(`${pane}?.textContent.endsWith("FATAL 订单，异常！")`);
    assert.equal(await app.ev(`${codec}.value`), "gb18030");
    assert.equal(await app.hitAt(codec), "self");
    await app.ev(`${codec}.focus()`);
    await app.key("ArrowUp");
    await app.until(`${codec}.value === "utf-8" && ${pane}.textContent.includes("�")`);
    await app.ev(`${codec}.focus()`);
    await app.key("ArrowDown");
    await app.until(`${pane}.textContent.endsWith("FATAL 订单，异常！")`);
    await app.click('document.querySelector(".excerpt input")');
    await app.type("订单，异常！");
    await app.key("Enter");
    await app.until('document.querySelector(".excerpt mark")?.textContent === "订单，异常！"');
    assert.equal(await app.ev(`${pane}.textContent.includes("FATAL")`), false);
    await app.click('document.querySelector(".excerpt form button")');
    await app.until(`${pane}.textContent.endsWith("FATAL 订单，异常！")`);
    assert.equal(await app.hitAt(use), "self");
    await app.click(use);
    await app.until(`!${pane}`);
    const sent = await send();
    assert.match(sent, /FATAL 订单，异常！/);
    assert.doesNotMatch(sent, /�/);
    assert.ok(sent.length < 35000);
  });

  it("extracts both sheets from a dropped BIFF workbook with a Chinese filename", async () => {
    const workbook = readFileSync(new URL("./fixtures/stock.xls", import.meta.url));
    await app.ev(`(() => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob("${workbook.toString("base64")}"), c => c.charCodeAt(0));
      data.items.add(new File([bytes], "产品进货台账-字段取值逻辑.xls", {type:"application/vnd.ms-excel"}));
      document.querySelector(".composer").dispatchEvent(new DragEvent("drop", {dataTransfer:data,bubbles:true,cancelable:true}));
    })()`);
    await app.until(
      'document.querySelector(".attach-ref")?.textContent.includes("字段取值逻辑.xls")',
    );
    await app.shot("import-xls");
    const sent = await send();
    assert.match(sent, /进货台账 ===[\s\S]*齿轮，配件！[\s\S]*D2\s+28\.75[\s\S]*C3\s+-5/);
    assert.match(sent, /取值逻辑 ===[\s\S]*数量按入库单汇总。/);
    assert.doesNotMatch(sent, /�/);
  });

  it("reads a named xlsx sheet, inline Chinese text and the cached formula value", async () => {
    await app.chooseFile('.composer input[type="file"]', "stock.xlsx");
    await app.until('document.querySelector(".attach-ref")?.textContent.includes("stock.xlsx")');
    const sent = await send();
    assert.match(
      sent,
      /产品进货台账 ===[\s\S]*A1\s+单价（元），含税！[\s\S]*B1\s+39\.9[\s\S]*C1\s+79\.8/,
    );
    assert.doesNotMatch(sent, /�|B1\*2/);
  });

  it("pages through extracted values and sends only the selected spreadsheet text", async () => {
    await app.chooseFile('.composer input[type="file"]', "large.xls");
    await app.until(`${choose}?.textContent.includes("开头")`);
    await app.click(choose);
    await app.until(`${pane}?.textContent.includes("进货清单")`);
    assert.equal(await app.ev('!!document.querySelector(".excerpt select")'), false);
    await app.click('document.querySelector(".excerpt-pages button:last-child")');
    await app.until(`${pane}?.textContent.includes("合计金额")`);
    assert.equal(await app.hitAt(use), "self");
    await app.shot("import-excerpt");
    await app.click(use);
    const sent = await send();
    assert.match(sent, /Partial spreadsheet text: bytes/);
    assert.match(sent, /合计金额/);
    assert.doesNotMatch(sent, /Table 1|<table>|�/);
  });

  it("gives a spreadsheet-specific error for an invalid workbook", async () => {
    await app.chooseFile('.composer input[type="file"]', "broken.xls");
    await app.until(
      'document.querySelector(".attach-row .warn")?.textContent.includes("无法解析为表格")',
    );
    assert.equal(await app.ev('!!document.querySelector(".attach-ref")'), false);
  });

  it("still rejects binary files and oversized images from the picker", async () => {
    for (const name of ["binary.dat", "oversize.png"]) {
      await app.chooseFile('.composer input[type="file"]', name);
      await app.until(
        `document.querySelector(".attach-row .warn")?.textContent.includes("${name}")`,
      );
      assert.equal(await app.ev('!!document.querySelector(".attach-ref")'), false);
    }
  });
});
