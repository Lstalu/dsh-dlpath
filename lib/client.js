/* global window, fetch */
// dsh-dlpath 固定下载路径插件（浏览器半体）：侧边栏 → 设置 →「下载存储」设置页。
// 与宿主通过 /dlpath-api/* JSON API 通信（fetch 同源），不再依赖动态插件的 host.call。
window.__ModuleLoader__.load({
  id: "dsh-dlpath",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const React = require("react");
    const { useState, useEffect } = React;

    const api = (path, body) =>
      fetch(path, body
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : undefined).then((r) => r.json());

    const S = {
      card: { display: "flex", flexDirection: "column", gap: 12, padding: "4px 0 16px", maxWidth: 640 },
      badge: { display: "inline-block", padding: "1px 8px", borderRadius: 10, fontSize: 12, lineHeight: "18px", whiteSpace: "nowrap" },
      badgeBad: { background: "#fde2e2", color: "#b42318" },
      badgeGood: { background: "#e3f5e5", color: "#18794e" },
      badgeNeutral: { background: "#eceef1", color: "#555c66" },
      row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      input: { flex: 1, minWidth: 240, padding: "6px 10px", border: "1px solid #d4d8de", borderRadius: 6, background: "transparent", color: "inherit", fontFamily: "inherit", fontSize: 13 },
      btn: { padding: "5px 12px", border: "1px solid #d4d8de", borderRadius: 6, background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13 },
      rule: { border: "1px solid #d4d8de", borderRadius: 8, padding: "10px 14px", fontSize: 12.5, lineHeight: 1.7, color: "#66707a" },
      files: { border: "1px solid #d4d8de", borderRadius: 8, padding: "8px 12px" },
      muted: { color: "#66707a", fontSize: 12 },
    };

    const fmtSize = (n) => {
      if (n == null) return "";
      if (n < 1024) return n + " B";
      if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
      return (n / 1048576).toFixed(2) + " MB";
    };

    function StorageSettings({ uiWorkspace }) {
      const [status, setStatus] = useState(null);
      const [dirText, setDirText] = useState("");
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState(null);
      const [files, setFiles] = useState(null);

      const refresh = () => {
        api("/dlpath-api/status").then((s) => { setStatus(s); setDirText(s.dir); }).catch((e) => setMsg("读取状态失败: " + String(e)));
        api("/dlpath-api/list").then((l) => setFiles(l)).catch(() => setFiles(null));
      };
      useEffect(() => { refresh(); }, []);

      const save = async () => {
        setBusy(true); setMsg(null);
        try {
          const r = await api("/dlpath-api/set-dir", { dir: dirText });
          if (r && r.ok) { setMsg("已保存，存储位置: " + r.dir); setStatus(r); setDirText(r.dir); }
          else { setMsg("保存失败: " + ((r && r.message) || "未知错误")); }
        } catch (e) { setMsg("保存失败: " + String(e)); }
        setBusy(false);
      };

      const browse = async () => {
        if (!uiWorkspace) { setMsg("当前客户端未提供目录选择服务，请手动输入路径"); return; }
        try { const picked = await uiWorkspace.pickDirectory(); if (picked) setDirText(picked); }
        catch (e) { setMsg("选择目录失败: " + String(e)); }
      };

      const reset = async () => {
        setBusy(true);
        try { const r = await api("/dlpath-api/reset"); setStatus(r); setDirText(r.dir); setMsg("已恢复默认位置"); }
        catch (e) { setMsg("失败: " + String(e)); }
        setBusy(false);
      };

      const badge = (text, extra) => React.createElement("span", { style: Object.assign({}, S.badge, extra) }, text);
      const statusRow = status
        ? React.createElement("div", { style: S.row },
            React.createElement("span", null, "当前存储位置: "),
            React.createElement("strong", null, status.dir),
            status.onC ? badge("在 C 盘，建议改到其他盘", S.badgeBad) : badge("非 C 盘", S.badgeGood),
            status.exists ? badge("目录已就绪", S.badgeGood) : badge("目录尚未创建", S.badgeNeutral))
        : null;

      const fileRows = files && files.entries && files.entries.length > 0
        ? files.entries.map((f) =>
            f.type === "directory"
              ? React.createElement("div", { key: f.name, style: Object.assign({ justifyContent: "space-between", padding: "2px 0" }, S.row) },
                  React.createElement("span", { style: { fontWeight: 600 } }, "📁 " + f.name),
                  React.createElement("span", { style: S.muted }, "文件夹"))
              : React.createElement("div", { key: f.name, style: Object.assign({ justifyContent: "space-between", padding: "2px 0" }, S.row) },
                  React.createElement("a", { href: "/dlpath/" + encodeURIComponent(f.name), download: f.name, target: "_blank", rel: "noopener", style: { color: "#3b82f6", textDecoration: "none" } }, f.name),
                  React.createElement("span", { style: S.muted }, fmtSize(f.size))))
        : React.createElement("div", { style: Object.assign({}, S.muted, { fontSize: 12.5 }) }, "（目录为空或尚未创建）");

      const essentialList = status && status.essential && status.essential.length > 0
        ? React.createElement("ul", { style: { margin: "6px 0 0", paddingLeft: 18 } },
            status.essential.map((e) => React.createElement("li", { key: e }, e)))
        : null;

      return React.createElement("div", { style: S.card },
        React.createElement("div", null,
          React.createElement("h3", { style: { margin: "0 0 8px" } }, "下载存储位置"),
          statusRow,
          React.createElement("div", { style: Object.assign({ marginTop: 2 }, S.muted) },
            "配置保存在 " + (status ? status.configPath : "")),
          React.createElement("div", { style: Object.assign({ marginTop: 10 }, S.row) },
            React.createElement("input", {
              style: S.input,
              value: dirText,
              onChange: (e) => setDirText(e.target.value),
              placeholder: "默认存储位置，例如 D:\\Downloads",
            }),
            React.createElement("button", { style: S.btn, onClick: browse, disabled: busy }, "浏览…"),
            React.createElement("button", { style: S.btn, onClick: save, disabled: busy }, "保存"),
            React.createElement("button", { style: S.btn, onClick: reset, disabled: busy }, "恢复默认")),
          React.createElement("div", { style: { fontSize: 12.5, minHeight: 18 } }, msg || "")),
        React.createElement("div", { style: S.rule },
          React.createElement("strong", null, "落盘规则"),
          React.createElement("div", null, status ? status.rule : "加载中…"),
          React.createElement("div", { style: { marginTop: 6 } }, "以下路径必须留在 C 盘，不会被重定向:"),
          essentialList),
        React.createElement("div", { style: S.files },
          React.createElement("div", { style: { fontWeight: 600, marginBottom: 6 } }, "存储目录内容（下载会产生时间戳文件夹）"),
          fileRows));
    }

    const name = "dlpath";
    const inject = ["slots", "uiWorkspace"];

    function apply(ctx) {
      const uiWorkspace = ctx.get("uiWorkspace");
      ctx.effect(() =>
        ctx.slots.register(
          { name: "settings.section", id: "download-path", order: 90, label: () => "下载存储" },
          () => React.createElement(StorageSettings, { uiWorkspace })
        ));
    }

    module.exports = { name, inject, apply };
    return module.exports;
  },
});
