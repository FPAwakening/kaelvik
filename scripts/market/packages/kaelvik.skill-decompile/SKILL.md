---

name: decompile
description: 分析 PE 二进制（.exe/.dll）——导入表、区段、.NET 元数据、反汇编；用于企业自有或获授权的资产审计、失传源码的内部组件摸底。第三方闭源软件的逆向受其许可协议约束，不要用于绕过授权或提取他人机密。
---

# 二进制分析（PE / .NET）

分析 `.exe`、`.dll`、`.sys` 等 PE 文件。诚实的能力边界：**原生二进制只能反汇编不能还原 C/C++；.NET 程序集不借助 ILSpy 时只能拿到元数据骨架而非完整方法体 C#**。先判断目标类型，再选路线。

## 第 0 步：判断二进制类型

```bash
python -c "
import sys
data = open(sys.argv[1], 'rb').read()
# PE 头偏移在 0x3c
pe = int.from_bytes(data[0x3c:0x40], 'little')
is_pe = data[pe:pe+4] == b'PE\x00\x00'
# .NET 程序集在数据目录第 14 项（COM 描述符）非零
print('PE' if is_pe else 'not-PE')
" <文件路径>
```

更可靠的做法是直接进第 1 步用 pefile——解析失败就说明不是有效 PE。

## 第 1 步：准备 Python 库（首次需要网络放行）

分析依赖 `pefile`（PE 结构）和 `capstone`（反汇编）。沙箱里首次安装需要批准网络访问：

```bash
python -m pip install --user pefile capstone
```

装不上就告诉用户需要放行 `pypi.org`，不要换来源不明的镜像。装过一次后持续可用。

## 第 2 步：PE 骨架（所有二进制，先做）

导入表往往比代码更能说明一个二进制"是干什么的"：

```python
import pefile
pe = pefile.PE(path)
print("机器:", hex(pe.FILE_HEADER.Machine), "子系统:", pe.OPTIONAL_HEADER.Subsystem)
print("编译时间戳:", pe.FILE_HEADER.TimeDateStamp)
for section in pe.sections:
    print("区段:", section.Name.rstrip(b"\x00"), hex(section.VirtualAddress), section.Misc_VirtualSize)
if hasattr(pe, "DIRECTORY_ENTRY_IMPORT"):
    for entry in pe.DIRECTORY_ENTRY_IMPORT:
        print("DLL:", entry.dll.decode())
        for imp in entry.imports[:30]:
            print("  ", imp.name.decode() if imp.name else f"ord{imp.ordinal}")
if hasattr(pe, "DIRECTORY_ENTRY_EXPORT"):
    for exp in pe.DIRECTORY_ENTRY_EXPORT.symbols:
        print("导出:", exp.name.decode() if exp.name else f"ord{exp.ordinal}")
```

要点：导入 `WinCrypt`/`BCrypt` 说明有加密；`WinINet`/`WinHTTP`/`WS2_32` 说明联网；`advapi32` 的注册表函数说明持久化可能。`.NET` 程序集的导入极少（只有 `mscoree.dll` 的 `_CorExeMain`/`_CorDllMain`）——**导入表很空几乎就是 .NET 的铁证**。

## 第 3A 步：.NET 程序集 —— 用 PowerShell 反射拿元数据（Windows 自带，无需安装）

.NET 程序集（ERP 场景的主力）。机器上没有 ILSpy 时，PowerShell 反射能拿到完整的类型/方法签名/属性/引用程序集，覆盖大多数"这个 DLL 提供什么接口"的问题：

```powershell
$asm = [System.Reflection.Assembly]::ReflectionOnlyLoadFrom("完整路径.dll")
$asm.GetReferencedAssemblies() | ForEach-Object { "引用: " + $_.FullName }
foreach ($type in $asm.GetTypes()) {
  "类型: " + $type.FullName
  foreach ($m in $type.GetMethods([System.Reflection.BindingFlags]"Public,NonPublic,Instance,Static,DeclaredOnly")) {
    "  方法: " + $m.ToString()
  }
  foreach ($p in $type.GetProperties()) { "  属性: " + $p.ToString() }
}
```

大程序集输出很长，按命名空间或类型名过滤。字符串常量和配置键用 `strings` 风格的提取（UTF-16 小端是 .NET 字符串的存储形式）：

```bash
python -c "
import re, sys
data = open(sys.argv[1], 'rb').read()
# UTF-16LE 可打印字符串，至少 6 个字符
for m in re.finditer(rb'(?:[\x20-\x7e]\x00){6,}', data):
    print(m.group().decode('utf-16-le'))
" <文件路径>
```

**边界要诚实**：反射拿不到方法体。用户需要完整 C# 还原时，告诉他这需要 ILSpy（`dotnet tool install -g ilspycmd` 需要 .NET SDK 和网络），不要假装反汇编输出就是源代码。

## 第 3B 步：原生二进制 —— capstone 反汇编

原生 x64 代码（`.text` 区段）。反汇编产物是汇编，价值在于 API 调用序列和字符串交叉引用，不是还原算法：

```python
import pefile
from capstone import Cs, CS_ARCH_X86, CS_MODE_64
pe = pefile.PE(path)
text = next(s for s in pe.sections if s.Name.startswith(b".text"))
md = Cs(CS_ARCH_X86, CS_MODE_64)
base = pe.OPTIONAL_HEADER.ImageBase + text.VirtualAddress
for insn in md.disasm(text.get_data(), base):
    if insn.mnemonic in ("call", "jmp"):
        print(hex(insn.address), insn.mnemonic, insn.op_str)
```

从导出函数或入口点反汇编比全量线性扫描有意义得多。遇到混淆/加壳（区段名怪异、熵高、导入极少但不是 .NET）就直说：静态分析价值有限，不要硬编结论。

## 报告格式

给用户的结果按这个顺序：二进制类型判断依据 → 用途推断（基于导入/字符串的证据）→ 关键接口或行为清单 → 不确定的部分明确标注"推断"。**永远区分"证据"和"猜测"**——逆向分析里把猜测当事实是最坏的结果。

## 法律边界

只分析企业自有、获授权或开源许可允许的二进制。用户要求绕过授权验证、提取他人加密密钥或破解第三方商业软件时拒绝，并说明原因。
