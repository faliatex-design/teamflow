import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { createClient } from "@supabase/supabase-js";

// ─── Supabase client ──────────────────────────────────────────────────────────
// Las claves vienen de variables de entorno (Vercel → Settings → Environment Variables).
// La "anon key" es pública por diseño: lo que protege los datos son las reglas RLS de la base.
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

// Supabase devuelve { data, error }: si hay error, lo lanzamos.
// Así nunca confundimos "la base no contestó" con "la base está vacía".
const check = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

const childTable = (table) => ({ table, toRow: x => ({ id: x.id, client_id: x.clientId, data: x }), fromRow: r => r.data });
const TABLES = {
  "tf-clients":  { table: "clients", toRow: c => ({ id: c.id, data: c, public_token: c.publicToken || null }), fromRow: r => ({ ...r.data, publicToken: r.public_token || null }) },
  "tf-tags":     childTable("tags"),
  "tf-tasks":    childTable("tasks"),
  "tf-pages":    childTable("pages"),
  "tf-meetings": childTable("meetings"),
};
// Clientes primero: el resto depende de que el cliente exista
const DATA_KEYS = ["tf-clients", "tf-tags", "tf-tasks", "tf-pages", "tf-meetings"];

const storage = {
  async get(key) { const t = TABLES[key]; return check(await supabase.from(t.table).select("*")).map(t.fromRow); },
  // Inserta o actualiza solo los ítems que cambiaron
  async upsert(key, items) { if (!items.length) return; const t = TABLES[key]; check(await supabase.from(t.table).upsert(items.map(t.toRow))); },
  // Borra solo los ids que se borraron explícitamente en esta sesión
  async remove(key, ids) { if (!ids.length) return; check(await supabase.from(TABLES[key].table).delete().in("id", ids)); },
};

const fromProfile = p => ({ id: p.id, name: p.name, email: p.email, avatar: p.avatar, color: p.color, role: p.role, allowedClients: p.allowed_clients || [] });
const profilesApi = {
  async list()           { return check(await supabase.from("profiles").select("*").order("created_at")).map(fromProfile); },
  async update(id, u)    { check(await supabase.from("profiles").update({ name: u.name, avatar: u.avatar, color: u.color, role: u.role, allowed_clients: u.allowedClients || [] }).eq("id", id)); },
};
const activityApi = {
  async list()   { return check(await supabase.from("activity").select("data").order("created_at", { ascending: false }).limit(200)).map(r => r.data); },
  async add(ev)  { check(await supabase.from("activity").insert({ id: ev.id, client_id: ev.meta?.clientId || null, data: ev })); },
};

const toSnapshot = (arr) => new Map((arr || []).map(i => [i.id, JSON.stringify(i)]));
const getAssigneeIds = (t) => t.assigneeIds || (t.assigneeId ? [t.assigneeId] : []);

// Copia de seguridad local (en el navegador de cada persona)
const LOCAL_BACKUP_KEY = "tf-backup";
const saveLocalBackup = (data) => {
  const payload = { savedAt: new Date().toISOString(), data };
  try { localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify(payload)); return; } catch {}
  // Si no entra (logos pesados), guardamos sin logos
  try {
    const slim = { ...data, clients: (data.clients || []).map(c => ({ ...c, logo: null })) };
    localStorage.setItem(LOCAL_BACKUP_KEY, JSON.stringify({ ...payload, data: slim, logosOmitted: true }));
  } catch (e) { console.warn("No se pudo guardar la copia local", e); }
};
const clearLocalBackup = () => { try { localStorage.removeItem(LOCAL_BACKUP_KEY); } catch {} };
const readLocalBackup = () => { try { return JSON.parse(localStorage.getItem(LOCAL_BACKUP_KEY)); } catch { return null; } };
const downloadJSON = (obj, filename) => {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ─── Activity logger ──────────────────────────────────────────────────────────
const createEvent = (type, description, userId, meta = {}) => ({
  id: "ev" + Date.now() + Math.random().toString(36).slice(2, 6),
  type, description, userId, meta, timestamp: Date.now(),
});

const TAG_PALETTE  = ["#3b6ef5","#e86c4a","#3db88a","#f0a030","#a855f7","#ec4899","#0ea5e9","#64748b"];
const priorityMap  = { high: { label: "Alta", color: "#e86c4a" }, medium: { label: "Media", color: "#f0a030" }, low: { label: "Baja", color: "#3db88a" } };
const statusMap    = { todo: { label: "Por hacer", color: "var(--tx3)" }, doing: { label: "En progreso", color: "#3b6ef5" }, blocked: { label: "Bloqueada", color: "#e86c4a" }, done: { label: "Completado", color: "#3db88a" } };
const ROLES = {
  admin:   { label: "Admin",   long: "Administrador", color: "#3b6ef5", desc: "Ve y edita todo. Gestiona usuarios, permisos y links públicos (Ajustes)." },
  partner: { label: "Partner", long: "Partner",       color: "#a855f7", desc: "Ve todos los clientes y puede crearlos y borrarlos. No accede a Ajustes." },
  member:  { label: "Miembro", long: "Miembro",       color: "var(--tx3)",    desc: "Ve solo los clientes que le asignés (o todos si no le asignás ninguno). No crea ni borra clientes." },
};
const roleOf = (u) => ROLES[u?.role] || ROLES.member;
const clientStatusMap = { active: { label: "Activo", color: "#3db88a" }, paused: { label: "En pausa", color: "#f0a030" }, closed: { label: "Cerrado", color: "var(--tx3)" } };

const getWeekBounds = (offsetWeeks = 0) => {
  const now = new Date(); const day = now.getDay();
  const monday = new Date(now); monday.setDate(now.getDate() - (day === 0 ? 6 : day - 1) + offsetWeeks * 7); monday.setHours(0,0,0,0);
  const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6); sunday.setHours(23,59,59,999);
  return { monday, sunday };
};
const toYMD = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; // fecha local, no UTC
const fmtTime = (ts) => {
  const d = new Date(ts); const now = new Date();
  const diff = Math.floor((now - d) / 60000);
  if (diff < 1)  return "ahora";
  if (diff < 60) return `hace ${diff}m`;
  if (diff < 1440) return `hace ${Math.floor(diff/60)}h`;
  return d.toLocaleDateString("es-AR", { day: "numeric", month: "short" });
};

// ─── Tema (claro inspirado en las presentaciones de Nista · oscuro "noche clara") ─
const THEME_CSS = `
:root, [data-theme="light"] {
  --font: "Aktiv Grotesk", "Helvetica Neue", Helvetica, Arial, sans-serif;
  --bg: #f2f2f2;          /* fondo de página, como las slides de Nista */
  --surface: #e9e9e9;     /* tarjetas: gris sobre gris, sin bordes */
  --surface-2: #e1e1e1;   /* filas y bloques dentro de tarjetas */
  --raised: #f8f8f8;      /* modales, menús, login */
  --field: #f2f2f2;       /* campos de formulario */
  --tx: #111111; --tx2: #4a4a4a; --tx3: #767676; --tx4: #a2a2a2; --tx5: #c4c4c4;
  --line: rgba(0,0,0,.07); --line-soft: rgba(0,0,0,.045); --line-strong: rgba(0,0,0,.16);
  --inv: #111111; --inv-tx: #f2f2f2;
  --accent: #3b6ef5;
  --danger-bg: #f8e3dd; --danger-line: #efc4b8; --ok-bg: #e2efe6; --warn-bg: #f6ecda;
  --shadow: 0 12px 40px rgba(0,0,0,.10);
  color-scheme: light;
}
[data-theme="dark"] {
  --bg: #1b1e25;          /* noche clara: azul grisáceo, no negro */
  --surface: #242832;
  --surface-2: #2c313c;
  --raised: #2a2f3a;
  --field: #20242c;
  --tx: #eef0f4; --tx2: #b9bec9; --tx3: #8d93a0; --tx4: #666c79; --tx5: #4d535f;
  --line: rgba(255,255,255,.07); --line-soft: rgba(255,255,255,.045); --line-strong: rgba(255,255,255,.15);
  --inv: #eef0f4; --inv-tx: #1b1e25;
  --accent: #6b93ff;
  --danger-bg: rgba(232,108,74,.14); --danger-line: rgba(232,108,74,.32); --ok-bg: rgba(61,184,138,.13); --warn-bg: rgba(240,160,48,.13);
  --shadow: 0 16px 48px rgba(0,0,0,.45);
  color-scheme: dark;
}
html, body { margin: 0; background: var(--bg); color: var(--tx); font-family: var(--font); -webkit-font-smoothing: antialiased; }
* { box-sizing: border-box; }
button, input, select, textarea { font-family: inherit; color: inherit; }
input, select, textarea { color: var(--tx); }
::placeholder { color: var(--tx4); }
input[type="date"] { color-scheme: inherit; }
h1, h2, h3 { letter-spacing: -0.025em; }
.tf-num { font-variant-numeric: tabular-nums; }
.tf-eyebrow { color: var(--tx4); font-weight: 600; letter-spacing: -0.02em; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

// Estilos de layout y componentes (comparten los tokens del tema)
const APP_CSS = `
.tf-shell { display: flex; min-height: 100vh; background: var(--bg); color: var(--tx); }
.tf-sidebar { width: 232px; background: var(--bg); display: flex; flex-direction: column; position: sticky; top: 0; height: 100vh; flex-shrink: 0; z-index: 100; transition: transform .25s ease; }
.tf-nav-btn { display: flex; align-items: center; gap: 12px; width: 100%; padding: 9px 12px; border-radius: 10px; border: none; cursor: pointer; background: transparent; color: var(--tx3); font-size: 14px; font-weight: 500; margin-bottom: 2px; text-align: left; transition: background .15s, color .15s; }
.tf-nav-btn:hover { color: var(--tx); background: var(--surface); }
.tf-nav-btn.active { color: var(--tx); background: var(--surface); font-weight: 600; }
.tf-side-link { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 12px; border: none; background: none; cursor: pointer; color: var(--tx3); font-size: 13px; border-radius: 8px; }
.tf-side-link:hover { color: var(--tx); background: var(--surface); }
.tf-topbar { display: none; }
.tf-main { flex: 1; padding: 44px 48px 64px; max-width: 1180px; min-width: 0; }
.tf-overlay { display: none; }
.tf-hamburger-close { display: none !important; }
.tf-backdrop { position: fixed; inset: 0; background: rgba(10,12,16,.45); backdrop-filter: blur(6px); z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; }
.tf-modal-inner { background: var(--raised); width: 100%; max-width: 540px; max-height: 90vh; overflow: auto; border-radius: 20px; box-shadow: var(--shadow); }
.tf-modal-wide { max-width: 700px; }
.tf-icon-btn { background: none; border: none; cursor: pointer; color: var(--tx3); padding: 6px; border-radius: 8px; display: flex; }
.tf-icon-btn:hover { color: var(--tx); background: var(--surface-2); }
.tf-label { display: block; font-size: 13px; font-weight: 500; color: var(--tx3); margin-bottom: 6px; }
.tf-field { width: 100%; padding: 11px 13px; border: 1px solid var(--line); border-radius: 10px; font-size: 14px; outline: none; background: var(--field); transition: border-color .15s, background .15s; }
.tf-field:focus { border-color: var(--accent); background: var(--raised); }
.tf-btn { padding: 10px 18px; border-radius: 10px; font-size: 14px; font-weight: 600; cursor: pointer; transition: opacity .15s, transform .05s; }
.tf-btn:hover:not(:disabled) { opacity: .88; }
.tf-btn:active:not(:disabled) { transform: translateY(1px); }
.tf-btn:disabled { opacity: .45; cursor: not-allowed; }
.tf-card { background: var(--surface); border-radius: 16px; min-width: 0; }
.tf-stat { background: var(--surface); border-radius: 16px; padding: 20px 22px; }
.tf-stat-value { font-size: 40px; line-height: 1; font-weight: 600; letter-spacing: -0.04em; font-variant-numeric: tabular-nums; }
.tf-stat-label { margin-top: 10px; font-size: 13px; color: var(--tx3); }
.tf-auth { min-height: 100vh; display: grid; grid-template-columns: 1fr 1fr; background: var(--bg); color: var(--tx); }
.tf-auth-brand { background: #0d0d0f; color: #f2f2f2; padding: 64px; display: flex; flex-direction: column; justify-content: flex-end; }
.tf-auth-brand span { color: #6e6e73 !important; }
.tf-auth-card { align-self: center; justify-self: center; width: 100%; max-width: 380px; padding: 40px 24px; }
.tf-quick { display: flex; align-items: center; gap: 12px; background: var(--surface); border-radius: 14px; padding: 6px 8px 6px 18px; margin-bottom: 16px; color: var(--tx3); border: 1px solid transparent; transition: border-color .15s; }
.tf-quick:focus-within { border-color: var(--line-strong); }
.tf-quick input { flex: 1; min-width: 0; background: none; border: none; outline: none; font-size: 15px; padding: 10px 0; color: var(--tx); }
.tf-quick select { background: var(--surface-2); border: none; border-radius: 10px; padding: 9px 12px; font-size: 13px; color: var(--tx2); max-width: 40%; cursor: pointer; }
.tf-task-row { display: flex; align-items: center; gap: 12px; padding: 14px 20px; cursor: pointer; transition: background .12s; }
.tf-task-row + .tf-task-row { border-top: 1px solid var(--line-soft); }
.tf-task-row:hover { background: var(--surface-2); }
.tf-task-row .tf-row-del { opacity: 0; }
.tf-task-row:hover .tf-row-del, .tf-task-row:focus-within .tf-row-del { opacity: 1; }
.tf-prio { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.tf-meta-item { display: inline-flex; align-items: center; gap: 4px; color: var(--tx3); text-decoration: none; }
.tf-avatars { display: flex; }
.tf-avatars > * + * { margin-left: -6px; box-shadow: 0 0 0 2px var(--surface); }
.tf-status-select { border: none; border-radius: 999px; font-size: 12px; font-weight: 600; cursor: pointer; outline: none; appearance: none; -webkit-appearance: none; text-align: center; }
.tf-blocked-note { margin-top: 6px; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #e5533d; background: var(--danger-bg); padding: 4px 9px; border-radius: 8px; }
.tf-board { display: grid; grid-template-columns: repeat(4, minmax(240px, 1fr)); gap: 12px; overflow-x: auto; padding-bottom: 6px; align-items: start; }
.tf-col { background: var(--surface); border-radius: 16px; padding: 12px; min-height: 220px; display: flex; flex-direction: column; gap: 8px; transition: box-shadow .12s; }
.tf-col.over { box-shadow: inset 0 0 0 2px var(--accent); }
.tf-col-head { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; padding: 4px 6px 6px; }
.tf-col-empty { font-size: 13px; color: var(--tx4); border: 1.5px dashed var(--line-strong); border-radius: 12px; padding: 18px; text-align: center; }
.tf-kcard { background: var(--raised); border-radius: 12px; padding: 12px 14px; cursor: grab; box-shadow: 0 1px 0 var(--line); transition: transform .12s, box-shadow .12s, opacity .12s; }
.tf-kcard:hover { box-shadow: 0 4px 16px rgba(0,0,0,.08); }
.tf-kcard.dragging { opacity: .4; }
.tf-kcard .tf-avatars > * + * { box-shadow: 0 0 0 2px var(--raised); }
.tf-seg { display: inline-flex; background: var(--surface); border-radius: 12px; padding: 4px; gap: 2px; }
.tf-seg button { display: inline-flex; align-items: center; gap: 6px; border: none; background: none; padding: 7px 12px; border-radius: 9px; font-size: 13px; font-weight: 500; color: var(--tx3); cursor: pointer; }
.tf-seg button.on { background: var(--raised); color: var(--tx); box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.tf-chip-filter { padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 500; border: 1px solid var(--line); background: transparent; color: var(--tx2); cursor: pointer; }
.tf-chip-filter:hover { border-color: var(--line-strong); }
.tf-chip-filter.on { background: var(--inv); color: var(--inv-tx); border-color: var(--inv); }
.tf-search { display: flex; align-items: center; gap: 8px; background: var(--surface); border-radius: 10px; padding: 0 12px; color: var(--tx3); }
.tf-search input { background: none; border: none; outline: none; padding: 9px 0; font-size: 14px; width: 170px; color: var(--tx); }
.tf-select-sm { background: var(--surface); border: none; border-radius: 10px; padding: 9px 12px; font-size: 13px; color: var(--tx2); cursor: pointer; }
.tf-client-card { background: var(--surface); border-radius: 16px; padding: 22px; cursor: pointer; transition: background .15s, transform .15s; display: flex; flex-direction: column; }
.tf-client-card:hover { background: var(--surface-2); }
.tf-client-foot { display: flex; gap: 14px; flex-wrap: wrap; margin-top: auto; padding-top: 18px; font-size: 13px; color: var(--tx3); }
.tf-client-foot strong { color: var(--tx); font-weight: 600; }
.tf-service { font-size: 12px; font-weight: 500; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--line-strong); color: var(--tx2); }
.tf-back { display: inline-flex; align-items: center; gap: 4px; background: none; border: none; cursor: pointer; color: var(--tx3); font-size: 14px; padding: 0; margin-bottom: 24px; }
.tf-back:hover { color: var(--tx); }
.tf-client-head { display: flex; align-items: flex-start; gap: 24px; margin-bottom: 32px; flex-wrap: wrap; }
.tf-cal { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; }
.tf-cal-dow { font-size: 12px; color: var(--tx3); padding: 0 8px 4px; }
.tf-cal-cell { background: var(--surface); border-radius: 12px; min-height: 112px; padding: 8px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.tf-cal-add { width: 24px; height: 24px; border-radius: 7px; border: none; background: transparent; color: var(--tx4); cursor: pointer; display: flex; align-items: center; justify-content: center; opacity: 0; transition: opacity .12s, background .12s; }
.tf-cal-cell:hover .tf-cal-add, .tf-cal-add:focus-visible, .tf-cal-add[aria-expanded="true"] { opacity: 1; }
.tf-cal-add:hover { background: var(--surface-2); color: var(--tx); }
@media (hover: none) { .tf-cal-add { opacity: 1; } }
.tf-menu { position: absolute; top: 28px; right: 0; z-index: 50; background: var(--raised); border-radius: 12px; box-shadow: var(--shadow); padding: 6px; min-width: 150px; display: flex; flex-direction: column; }
.tf-menu button { display: flex; align-items: center; gap: 8px; border: none; background: none; padding: 9px 10px; border-radius: 8px; font-size: 14px; color: var(--tx); cursor: pointer; text-align: left; }
.tf-menu button:hover { background: var(--surface-2); }
.tf-cal-cell.empty { background: transparent; }
.tf-cal-cell.today { box-shadow: inset 0 0 0 1.5px var(--tx); }
.tf-cal-day { font-size: 13px; color: var(--tx3); margin-bottom: 2px; }
.tf-cal-cell.today .tf-cal-day { color: var(--tx); font-weight: 700; }
.tf-cal .tf-chip { background: var(--surface-2); }
@media (max-width: 768px) { .tf-cal-cell { min-height: 72px; padding: 5px; } .tf-cal .tf-chip span:last-child { display: none; } }
.tf-editor { background: var(--field); border: 1px solid var(--line); border-radius: 12px; transition: border-color .15s; }
.tf-editor:focus-within { border-color: var(--accent); background: var(--raised); }
.tf-editor-bar { display: flex; gap: 2px; padding: 6px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.tf-editor-bar button { min-width: 30px; height: 30px; border: none; background: none; border-radius: 8px; cursor: pointer; color: var(--tx2); font-size: 13px; font-weight: 600; }
.tf-editor-bar button:hover { background: var(--surface-2); color: var(--tx); }
.tf-editor-bar button.on { background: var(--inv); color: var(--inv-tx); }
.tf-prose .ProseMirror { min-height: 140px; padding: 12px 16px; outline: none; font-size: 15px; line-height: 1.6; color: var(--tx); }
.tf-prose-view .ProseMirror { min-height: 0; padding: 4px 0; font-size: 14px; color: var(--tx2); }
.tf-prose h2 { font-size: 22px; margin: 16px 0 6px; color: var(--tx); }
.tf-prose h3 { font-size: 17px; margin: 14px 0 4px; color: var(--tx); }
.tf-prose p { margin: 0 0 8px; }
.tf-prose ul, .tf-prose ol { padding-left: 22px; margin: 0 0 8px; }
.tf-prose blockquote { border-left: 3px solid var(--line-strong); margin: 8px 0; padding-left: 12px; color: var(--tx2); }
.tf-prose hr { border: none; border-top: 1px solid var(--line-strong); margin: 14px 0; }
.tf-prose a { color: var(--accent); }
.tf-prose ul[data-type="taskList"] { list-style: none; padding-left: 2px; }
.tf-prose ul[data-type="taskList"] li { display: flex; gap: 8px; align-items: flex-start; }
.tf-prose ul[data-type="taskList"] li > label { margin-top: 3px; }
.tf-prose ul[data-type="taskList"] li[data-checked="true"] > div { color: var(--tx4); text-decoration: line-through; }
.tf-prose p.is-editor-empty:first-child::before { content: attr(data-placeholder); color: var(--tx4); float: left; height: 0; pointer-events: none; }
.tf-verb { display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: var(--inv); color: var(--inv-tx); margin-right: 8px; vertical-align: 1px; white-space: nowrap; }
.tf-toggle { display: flex; gap: 12px; align-items: flex-start; background: var(--surface-2); border-radius: 12px; padding: 12px 14px; cursor: pointer; font-size: 14px; line-height: 1.4; }
.tf-toggle input { margin-top: 3px; width: 16px; height: 16px; accent-color: var(--inv); }
.tf-piece-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.tf-piece { background: var(--surface); border-radius: 16px; padding: 16px 18px; display: flex; flex-direction: column; min-width: 0; }
.tf-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.tf-stats.tf-stats-4 { grid-template-columns: repeat(4, 1fr); }
.tf-row { display: flex; align-items: center; gap: 12px; padding: 11px 0; }
.tf-row + .tf-row { border-top: 1px solid var(--line-soft); }
.tf-row-title { font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tf-row-meta { font-size: 12px; color: var(--tx3); margin-top: 3px; display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tf-pill { font-size: 12px; font-weight: 500; padding: 4px 9px; border-radius: 999px; white-space: nowrap; flex-shrink: 0; }
.tf-check { width: 20px; height: 20px; border-radius: 50%; border: 1.5px solid var(--line-strong); background: transparent; cursor: pointer; flex-shrink: 0; padding: 0; transition: border-color .15s, background .15s; }
.tf-check:hover { border-color: #16a34a; background: rgba(22,163,74,.12); }
.tf-subhead { font-size: 12px; color: var(--tx4); font-weight: 600; margin: 14px 0 2px; }
.tf-week { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; }
.tf-day { background: var(--surface-2); border-radius: 12px; padding: 10px; min-height: 120px; display: flex; flex-direction: column; gap: 6px; }
.tf-day.today { background: var(--raised); box-shadow: inset 0 0 0 1.5px var(--tx); }
.tf-day-head { display: flex; justify-content: space-between; font-size: 12px; color: var(--tx3); text-transform: capitalize; margin-bottom: 2px; }
.tf-day.today .tf-day-head { color: var(--tx); font-weight: 600; }
.tf-chip { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; background: var(--surface); border: none; border-radius: 8px; padding: 6px 8px; font-size: 12px; color: var(--tx); cursor: pointer; }
.tf-chip span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tf-chip-post { cursor: default; }
@media (max-width: 1000px) { .tf-week { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (max-width: 600px) { .tf-week { grid-template-columns: repeat(2, minmax(0, 1fr)); } .tf-stats.tf-stats-4 { grid-template-columns: repeat(2, 1fr); } }
.tf-2col { display: grid; grid-template-columns: minmax(0,1.6fr) minmax(0,1fr); gap: 16px; align-items: start; }
.tf-stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 16px; }
.tf-client-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; }
.tf-meeting-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
.tf-workload-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 14px; margin-bottom: 28px; }
.tf-workload-heatmap { display: grid; grid-template-columns: 140px repeat(7, 1fr); }
.tf-task-meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.tf-task-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.tf-week-summary { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); }
.tf-bottom-row { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 16px; margin-top: 16px; }
@media (max-width: 900px) { .tf-auth { grid-template-columns: 1fr; } .tf-auth-brand { padding: 40px 28px; min-height: 240px; } }
@media (max-width: 768px) {
  .tf-sidebar { position: fixed; top: 0; left: 0; height: 100vh; transform: translateX(-100%); box-shadow: var(--shadow); background: var(--raised); }
  .tf-sidebar.open { transform: translateX(0); }
  .tf-hamburger-close { display: flex !important; }
  .tf-topbar { display: flex; align-items: center; justify-content: space-between; padding: 14px 18px; background: var(--bg); position: sticky; top: 0; z-index: 90; }
  .tf-overlay { display: block; position: fixed; inset: 0; background: rgba(10,12,16,.45); z-index: 99; }
  .tf-main { padding: 20px 16px 80px; }
  .tf-2col { grid-template-columns: minmax(0,1fr); }
  .tf-stats { grid-template-columns: repeat(3, 1fr); }
  .tf-client-grid { grid-template-columns: 1fr; }
  .tf-meeting-grid { grid-template-columns: 1fr; }
  .tf-workload-cards { grid-template-columns: repeat(2, 1fr); }
  .tf-workload-heatmap { grid-template-columns: 80px repeat(7, 1fr); overflow-x: auto; font-size: 10px; }
  .tf-backdrop { align-items: flex-end; padding: 0; }
  .tf-modal-inner, .tf-modal-wide { max-width: 100%; border-radius: 20px 20px 0 0; max-height: 92vh; }
  .tf-week-summary { grid-template-columns: repeat(2, 1fr); }
  .tf-bottom-row { grid-template-columns: minmax(0,1fr); }
}
@media (max-width: 480px) { .tf-stats { grid-template-columns: repeat(2, 1fr); } .tf-workload-cards { grid-template-columns: 1fr; } }
`;
const GlobalStyles = () => <style>{THEME_CSS + APP_CSS}</style>;

const getInitialTheme = () => {
  try { const t = localStorage.getItem("tf-theme"); if (t === "light" || t === "dark") return t; } catch {}
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};
const useTheme = () => {
  const [theme, setTheme] = useState(getInitialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("tf-theme", theme); } catch {}
  }, [theme]);
  return [theme, () => setTheme(t => (t === "dark" ? "light" : "dark"))];
};

const NISTA_PATHS = ["M 167.996094 954.078125 C 167.996094 954.84375 167.851562 955.414062 167.554688 955.796875 C 167.257812 956.179688 166.640625 956.367188 165.707031 956.367188 L 160.863281 956.367188 C 159.421875 956.367188 158.167969 955.945312 157.101562 955.101562 C 156.042969 954.25 155.425781 953.101562 155.261719 951.65625 L 138.949219 843.230469 L 140.476562 951.019531 C 140.476562 952.71875 139.945312 954.035156 138.886719 954.972656 C 137.824219 955.90625 136.488281 956.367188 134.871094 956.367188 L 129.902344 956.367188 C 128.96875 956.367188 128.351562 956.179688 128.054688 955.796875 C 127.757812 955.414062 127.609375 954.84375 127.609375 954.078125 L 127.609375 787.425781 C 127.609375 786.578125 127.734375 785.980469 127.992188 785.640625 C 128.246094 785.304688 128.882812 785.128906 129.902344 785.128906 L 135.003906 785.128906 C 136.441406 785.128906 137.632812 785.558594 138.566406 786.40625 C 139.5 787.253906 140.09375 788.359375 140.351562 789.714844 L 156.789062 898.015625 L 155.261719 790.355469 C 155.171875 788.824219 155.679688 787.574219 156.785156 786.597656 C 157.890625 785.621094 159.207031 785.128906 160.738281 785.128906 L 165.832031 785.128906 C 166.765625 785.128906 167.359375 785.304688 167.613281 785.640625 C 167.871094 785.980469 167.996094 786.578125 167.996094 787.425781 Z M 167.996094 954.078125 ", "M 193.367188 953.183594 C 193.367188 955.3125 192.351562 956.371094 190.324219 956.371094 L 183.605469 956.371094 C 181.574219 956.371094 180.558594 955.3125 180.558594 953.183594 L 180.558594 790.351562 C 180.558594 788.824219 181.109375 787.574219 182.207031 786.597656 C 183.308594 785.621094 184.574219 785.132812 186.011719 785.132812 L 191.085938 785.132812 C 192.015625 785.132812 192.625 785.300781 192.917969 785.644531 C 193.21875 785.984375 193.367188 786.578125 193.367188 787.421875 Z M 193.367188 953.183594 ", "M 226.398438 958.472656 C 220.015625 958.472656 215.019531 956.796875 211.402344 953.441406 C 207.789062 950.085938 205.980469 945.859375 205.980469 940.765625 L 205.980469 898.207031 C 205.980469 897.019531 206.738281 896.429688 208.265625 896.429688 L 213.585938 896.429688 C 214.515625 896.429688 215.613281 896.726562 216.886719 897.320312 C 218.148438 897.914062 218.785156 899.019531 218.785156 900.632812 L 218.785156 940.511719 C 218.785156 942.210938 219.359375 943.722656 220.511719 945.035156 C 221.664062 946.351562 223.605469 947.007812 226.335938 947.007812 C 229.066406 947.007812 231.003906 946.351562 232.15625 945.035156 C 233.304688 943.71875 233.882812 942.207031 233.882812 940.511719 C 233.882812 931.761719 233.179688 923.519531 231.777344 915.789062 C 230.375 908.0625 228.648438 900.5625 226.605469 893.304688 C 224.5625 886.039062 222.304688 878.886719 219.835938 871.835938 C 217.367188 864.785156 215.109375 857.523438 213.066406 850.046875 C 211.023438 842.574219 209.300781 834.78125 207.898438 826.667969 C 206.492188 818.558594 205.789062 809.828125 205.789062 800.484375 C 205.789062 797.9375 206.261719 795.582031 207.195312 793.410156 C 208.132812 791.246094 209.496094 789.355469 211.285156 787.742188 C 213.074219 786.132812 215.222656 784.875 217.738281 783.984375 C 220.25 783.097656 223.085938 782.648438 226.238281 782.648438 C 229.394531 782.648438 232.222656 783.097656 234.742188 783.992188 C 237.25 784.886719 239.402344 786.148438 241.191406 787.773438 C 242.984375 789.398438 244.34375 791.289062 245.285156 793.46875 C 246.222656 795.640625 246.6875 798 246.6875 800.550781 L 246.6875 843.867188 C 246.6875 845.058594 245.960938 845.652344 244.515625 845.652344 L 239.132812 845.652344 C 238.109375 845.652344 236.980469 845.359375 235.742188 844.757812 C 234.503906 844.164062 233.882812 843.0625 233.882812 841.449219 L 233.882812 800.933594 C 233.882812 799.234375 233.304688 797.703125 232.148438 796.34375 C 230.988281 794.984375 229.042969 794.304688 226.304688 794.304688 C 223.5625 794.304688 221.59375 794.984375 220.390625 796.34375 C 219.191406 797.703125 218.59375 799.234375 218.59375 800.929688 C 218.59375 809.082031 219.277344 816.847656 220.644531 824.234375 C 222.015625 831.625 223.746094 838.882812 225.839844 846.015625 C 227.941406 853.148438 230.207031 860.28125 232.640625 867.414062 C 235.078125 874.542969 237.339844 881.933594 239.441406 889.574219 C 241.535156 897.21875 243.265625 905.238281 244.632812 913.644531 C 246.003906 922.054688 246.6875 931.09375 246.6875 940.773438 C 246.6875 945.867188 244.898438 950.09375 241.328125 953.445312 C 237.753906 956.796875 232.777344 958.472656 226.398438 958.472656 ", "M 293.777344 785.132812 C 295.21875 785.132812 295.945312 786.015625 295.945312 787.792969 L 295.945312 789.820312 C 295.945312 792.015625 295.410156 793.664062 294.351562 794.761719 C 293.289062 795.863281 291.777344 796.40625 289.828125 796.40625 L 281.929688 796.40625 L 281.929688 953.316406 C 281.929688 955.355469 280.957031 956.371094 279.015625 956.371094 L 272.164062 956.371094 C 270.136719 956.371094 269.125 955.355469 269.125 953.316406 L 269.125 796.40625 L 260.839844 796.40625 C 258.886719 796.40625 257.378906 795.863281 256.316406 794.761719 C 255.253906 793.664062 254.722656 792.015625 254.722656 789.820312 L 254.722656 787.792969 C 254.722656 786.015625 255.449219 785.132812 256.890625 785.132812 Z M 293.777344 785.132812 ", "M 305.761719 788.058594 L 292.257812 953.949219 C 292.191406 954.757812 291.882812 956.371094 294.292969 956.371094 L 300.148438 956.371094 C 302.203125 956.371094 305.375 955.21875 305.375 951.402344 L 314.675781 807.8125 L 323.851562 951.402344 C 323.851562 951.402344 324.070312 956.371094 329.078125 956.371094 L 334.9375 956.371094 C 336.105469 956.371094 337.15625 956.464844 336.976562 953.949219 C 336.976562 953.949219 323.773438 791.226562 323.46875 788.058594 C 323.320312 786.492188 322.984375 785.128906 319.011719 785.128906 L 311.039062 785.128906 C 309.445312 785.128906 305.742188 784.890625 305.761719 788.058594 "];

// Logo NISTA (vector extraído de la presentación comercial). Toma el color del texto.
const NistaLogo = ({ height = 18, style }) => (
  <svg viewBox="127.61 782.65 209.55 175.82" height={height} style={{ display: "block", ...style }} fill="currentColor" aria-label="NISTA">
    {NISTA_PATHS.map((d, i) => <path key={i} d={d} />)}
  </svg>
);

// ─── Icons ────────────────────────────────────────────────────────────────────
const Icon = ({ name, size = 16 }) => {
  const icons = {
    home:     "M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 22V12h6v10",
    clients:  "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
    tasks:    "M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11",
    calendar: "M3 4h18v18H3zM16 2v4M8 2v4M3 10h18",
    workload: "M12 20V10 M18 20V4 M6 20v-4",
    meeting:  "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    activity: "M22 12h-4l-3 9L9 3l-3 9H2",
    plus:     "M12 5v14M5 12h14",
    x:        "M18 6 6 18M6 6l12 12",
    edit:     "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7 M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z",
    trash:    "M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
    logout:   "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9",
    upload:   "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M17 8l-5-5-5 5 M12 3v12",
    link:     "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
    clock:    "M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20z M12 6v6l4 2",
    block:    "M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20z M4.93 4.93l14.14 14.14",
    chevL:    "M15 18l-6-6 6-6",
    chevR:    "M9 18l6-6-6-6",
    subtask:  "M9 17H5a2 2 0 0 0-2 2v0a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v0a2 2 0 0 0-2-2h-4 M12 3v10 M8 9l4 4 4-4",
    convert:  "M5 12h14 M12 5l7 7-7 7",
    tag:      "M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z M7 7h.01",
    eye:      "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6z",
    check:    "M20 6L9 17l-5-5",
    search:   "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.35-4.35",
    board:    "M3 3h7v18H3z M14 3h7v11h-7z",
    sun:      "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M12 1v2 M12 21v2 M4.22 4.22l1.42 1.42 M18.36 18.36l1.42 1.42 M1 12h2 M21 12h2 M4.22 19.78l1.42-1.42 M18.36 5.64l1.42-1.42",
    moon:     "M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z",
    arrow:    "M5 12h14 M13 6l6 6-6 6",
    key:      "M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4",
    settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {icons[name]?.split(" M").map((d, i) => <path key={i} d={i === 0 ? d : "M" + d} />)}
    </svg>
  );
};

// ─── Shared UI ────────────────────────────────────────────────────────────────
const Avatar = ({ user, size = 32 }) => (
  <div title={user?.name} style={{ width: size, height: size, borderRadius: "50%", background: user?.color || "#ccc", display: "flex", alignItems: "center", justifyContent: "center", fontSize: size * 0.35, fontWeight: 600, color: "#fff", flexShrink: 0, fontFamily: "inherit" }}>
    {user?.avatar || "?"}
  </div>
);
const ClientAvatar = ({ client, size = 42 }) => (
  client?.logo
    ? <img src={client.logo} alt={client.name} style={{ width: size, height: size, borderRadius: 10, objectFit: "cover", flexShrink: 0 }} />
    : <div style={{ width: size, height: size, borderRadius: 10, background: (client?.color || "#888") + "18", display: "flex", alignItems: "center", justifyContent: "center", fontSize: size * 0.35, fontWeight: 700, color: client?.color || "var(--tx3)", flexShrink: 0 }}>{client?.initials || "?"}</div>
);
const Badge = ({ label, color }) => (
  <span style={{ padding: "2px 8px", borderRadius: 4, fontSize: 11, fontWeight: 600, background: color + "18", color }}>{label}</span>
);
const TagChip = ({ tag }) => (
  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 20, fontSize: 11, fontWeight: 600, background: tag.color + "18", color: tag.color, whiteSpace: "nowrap" }}>{tag.label}</span>
);
const Modal = ({ title, onClose, children, wide }) => (
  <div className="tf-backdrop" onClick={e => e.target === e.currentTarget && onClose()}>
    <div className={`tf-modal-inner${wide ? " tf-modal-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title || undefined}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "24px 28px 0" }}>
        <h3 style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>{title}</h3>
        <button onClick={onClose} aria-label="Cerrar" className="tf-icon-btn"><Icon name="x" /></button>
      </div>
      <div style={{ padding: "20px 28px 28px" }}>{children}</div>
    </div>
  </div>
);
// Etiqueta de campo: chica, gris, sin mayúsculas forzadas (más editorial, como las presentaciones)
const FieldLabel = ({ children }) => <label className="tf-label">{children}</label>;
const Input = ({ label, ...props }) => (
  <div style={{ marginBottom: 16 }}>
    {label && <FieldLabel>{label}</FieldLabel>}
    <input {...props} className="tf-field" style={props.style} />
  </div>
);
const Textarea = ({ label, rows = 4, ...props }) => (
  <div style={{ marginBottom: 16 }}>
    {label && <FieldLabel>{label}</FieldLabel>}
    <textarea rows={rows} {...props} className="tf-field" style={{ resize: "vertical", ...props.style }} />
  </div>
);
const Select = ({ label, children, ...props }) => (
  <div style={{ marginBottom: 16 }}>
    {label && <FieldLabel>{label}</FieldLabel>}
    <select {...props} className="tf-field" style={{ cursor: "pointer" }}>{children}</select>
  </div>
);
const Btn = ({ children, variant = "primary", onClick, style = {}, disabled }) => {
  const styles = {
    primary:   { background: "var(--inv)", color: "var(--inv-tx)", border: "1px solid transparent" },
    secondary: { background: "var(--surface-2)", color: "var(--tx)", border: "1px solid transparent" },
    danger:    { background: "var(--danger-bg)", color: "#e5533d", border: "1px solid var(--danger-line)" },
    accent:    { background: "transparent", color: "var(--accent)", border: "1px solid var(--line-strong)" },
  };
  return <button onClick={onClick} disabled={disabled} className="tf-btn" style={{ ...styles[variant], ...style }}>{children}</button>;
};

// Encabezado de página al estilo Nista: línea gris arriba + título fuerte
const PageHeader = ({ eyebrow, title, muted, sub, action }) => (
  <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 16, marginBottom: 28, flexWrap: "wrap" }}>
    <div style={{ minWidth: 0 }}>
      {eyebrow && <div className="tf-eyebrow" style={{ fontSize: 26, lineHeight: 1.1, marginBottom: 2 }}>{eyebrow}</div>}
      <h2 style={{ margin: 0, fontSize: 34, lineHeight: 1.1, fontWeight: 700 }}>{title}{muted && <span style={{ color: "var(--tx5)" }}> {muted}</span>}</h2>
      {sub && <p style={{ margin: "8px 0 0", color: "var(--tx3)", fontSize: 14 }}>{sub}</p>}
    </div>
    {action}
  </div>
);

// ─── Logo Uploader ────────────────────────────────────────────────────────────
const LogoUploader = ({ client, onUpload }) => {
  const ref = useRef();
  // Se achica a 256px máx. para no inflar la base (antes se guardaba la imagen original en base64)
  const handleFile = (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f || !f.type.startsWith("image/")) return;
    if (f.size > 5 * 1024 * 1024) { window.alert("La imagen es muy pesada (máx. 5 MB)."); return; }
    const url = URL.createObjectURL(f); const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 256 / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.round(img.width * scale) || 256; c.height = Math.round(img.height * scale) || 256;
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); onUpload(c.toDataURL("image/png"));
    };
    img.onerror = () => { URL.revokeObjectURL(url); window.alert("No se pudo leer la imagen."); };
    img.src = url;
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
      <div style={{ position: "relative", cursor: "pointer" }} onClick={() => ref.current.click()}>
        <ClientAvatar client={client} size={80} />
        <div style={{ position: "absolute", inset: 0, borderRadius: 10, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", opacity: 0, transition: "opacity 0.2s", color: "#fff" }}
          onMouseEnter={e => e.currentTarget.style.opacity = 1} onMouseLeave={e => e.currentTarget.style.opacity = 0}><Icon name="upload" size={20} /></div>
      </div>
      <button onClick={() => ref.current.click()} style={{ background: "none", border: "1.5px dashed var(--line-strong)", borderRadius: 8, padding: "6px 14px", fontSize: 12, color: "var(--tx3)", cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 6 }}>
        <Icon name="upload" size={13} /> {client?.logo ? "Cambiar logo" : "Subir logo"}
      </button>
      {client?.logo && <button onClick={() => onUpload(null)} style={{ background: "none", border: "none", fontSize: 11, color: "#e86c4a", cursor: "pointer", fontFamily: "inherit" }}>Quitar logo</button>}
      <input ref={ref} type="file" accept="image/*" onChange={handleFile} style={{ display: "none" }} />
    </div>
  );
};

// ─── Tag Selector ─────────────────────────────────────────────────────────────
const TagSelector = ({ clientId, tags, selected, onChange, onDeleteTag }) => {
  const [newLabel, setNewLabel] = useState(""); const [newColor, setNewColor] = useState(TAG_PALETTE[0]); const [adding, setAdding] = useState(false);
  const clientTags = tags.filter(t => t.clientId === clientId);
  const toggle = (id) => onChange(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
  const createTag = () => { if (!newLabel.trim()) return; onChange([...selected], { label: newLabel.trim(), color: newColor, clientId }); setNewLabel(""); setAdding(false); };
  return (
    <div style={{ marginBottom: 16 }}>
      <label className="tf-label">Etiquetas</label>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
        {clientTags.length === 0 && !adding && <span style={{ fontSize: 12, color: "var(--tx4)" }}>Sin etiquetas para este cliente.</span>}
        {clientTags.map(tag => {
          const active = selected.includes(tag.id);
          return (
            <div key={tag.id} style={{ display: "flex", alignItems: "center", gap: 0, border: `1.5px solid ${tag.color}`, borderRadius: 20, overflow: "hidden" }}>
              <button onClick={() => toggle(tag.id)} style={{ padding: "3px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", border: "none", background: active ? tag.color : "transparent", color: active ? "#fff" : tag.color, transition: "all 0.15s" }}>{tag.label}</button>
              {onDeleteTag && <button onClick={(e) => { e.stopPropagation(); if (window.confirm(`¿Borrar la etiqueta "${tag.label}"?`)) onDeleteTag(tag.id); }} style={{ padding: "3px 7px 3px 4px", border: "none", background: active ? tag.color : "transparent", color: active ? "#fff" : tag.color, cursor: "pointer", fontSize: 11, opacity: 0.6, lineHeight: 1 }} title="Borrar etiqueta">×</button>}
            </div>
          );
        })}
      </div>
      {adding ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center", background: "var(--bg)", borderRadius: 8, padding: "10px 12px", flexWrap: "wrap" }}>
          <input value={newLabel} onChange={e => setNewLabel(e.target.value)} placeholder="Nombre" onKeyDown={e => e.key === "Enter" && createTag()} style={{ flex: 1, minWidth: 100, borderRadius: 6, padding: "6px 10px", fontSize: 13, fontFamily: "inherit", outline: "none", background: "var(--surface)" }} />
          <div style={{ display: "flex", gap: 4 }}>{TAG_PALETTE.map(c => <button key={c} onClick={() => setNewColor(c)} style={{ width: 18, height: 18, borderRadius: "50%", background: c, border: newColor === c ? "2.5px solid var(--inv)" : "2px solid #fff", cursor: "pointer", boxShadow: "0 0 0 1px var(--line-strong)" }} />)}</div>
          <Btn onClick={createTag} style={{ padding: "6px 12px", fontSize: 12 }}>Crear</Btn>
          <button onClick={() => setAdding(false)} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx3)" }}><Icon name="x" size={14} /></button>
        </div>
      ) : (
        <button onClick={() => setAdding(true)} style={{ display: "flex", alignItems: "center", gap: 4, background: "none", border: "1.5px dashed var(--line-strong)", borderRadius: 20, padding: "3px 12px", fontSize: 12, color: "var(--tx3)", cursor: "pointer", fontFamily: "inherit" }}><Icon name="plus" size={12} /> Nueva etiqueta</button>
      )}
    </div>
  );
};

// ─── Editor de bloques (estilo Notion) ────────────────────────────────────────
// Vive en RichText.jsx y se carga recién cuando hace falta (la app inicial queda liviana).
const LazyRich = lazy(() => import("./RichText.jsx"));
const RichEditor = ({ label, ...props }) => (
  <div style={{ marginBottom: 16 }}>
    {label && <FieldLabel>{label}</FieldLabel>}
    <Suspense fallback={<div className="tf-editor" style={{ minHeight: 190 }} />}><LazyRich mode="edit" {...props} /></Suspense>
  </div>
);
const RichView = (props) => <Suspense fallback={<p style={{ margin: 0, color: "var(--tx2)", whiteSpace: "pre-line", fontSize: 14 }}>{props.text}</p>}><LazyRich mode="view" {...props} /></Suspense>;

// ─── Subtask Modal ────────────────────────────────────────────────────────────
const SubtaskModal = ({ subtask, users, currentUser, onSave, onClose }) => {
  const [form, setForm] = useState({
    title:      subtask?.title      || "",
    assigneeId: subtask?.assigneeId || currentUser.id,
    dueDate:    subtask?.dueDate    || "",
    status:     subtask?.status     || "todo",
  });
  const valid = form.title.trim() && form.dueDate;
  return (
    <Modal title={subtask ? "Editar subtarea" : "Nueva subtarea"} onClose={onClose}>
      <Input label="Título" placeholder="Describe la subtarea..." value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} />
      <Select label="Asignar a" value={form.assigneeId} onChange={e => setForm({ ...form, assigneeId: e.target.value })}>{users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</Select>
      <Input label="Fecha límite" type="date" value={form.dueDate} onChange={e => setForm({ ...form, dueDate: e.target.value })} />
      <Select label="Estado" value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
        <option value="todo">Por hacer</option><option value="doing">En progreso</option><option value="done">Completado</option>
      </Select>
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        <Btn variant="secondary" onClick={onClose}>Cancelar</Btn>
        <Btn onClick={() => valid && onSave(form)} disabled={!valid}>{subtask ? "Guardar" : "Crear subtarea"}</Btn>
      </div>
    </Modal>
  );
};

// ─── Task Modal ───────────────────────────────────────────────────────────────
const TaskModal = ({ task, defaults = {}, clients, users, tags, setTags, currentUser, onSave, onClose }) => {
  const [form, setForm] = useState({
    title: task?.title || "", clientId: task?.clientId || defaults.clientId || clients[0]?.id || "",
    assigneeIds: task?.assigneeIds || (task?.assigneeId ? [task.assigneeId] : [currentUser.id]),
    startDate: task?.startDate || "", dueDate: task?.dueDate || defaults.dueDate || "",
    priority: task?.priority || "medium", status: task?.status || "todo",
    tagIds: task?.tagIds || [], hours: task?.hours || "", notes: task?.notes || "",
    blockedReason: task?.blockedReason || "", subtasks: task?.subtasks || [],
  });
  const [showSubtaskModal, setShowSubtaskModal] = useState(false);
  const [editingSubtask, setEditingSubtask]     = useState(null);

  const handleTagChange = (sel, newTag) => {
    if (newTag) { const c = { id: "tg" + Date.now(), ...newTag }; setTags(p => [...p, c]); setForm(f => ({ ...f, tagIds: [...sel, c.id] })); }
    else setForm(f => ({ ...f, tagIds: sel }));
  };
  const toggleAssignee = (id) => setForm(f => ({ ...f, assigneeIds: f.assigneeIds.includes(id) ? f.assigneeIds.filter(x => x !== id) : [...f.assigneeIds, id] }));
  const saveSubtask = (sf) => {
    if (editingSubtask) {
      setForm(f => ({ ...f, subtasks: f.subtasks.map(s => s.id === editingSubtask.id ? { ...s, ...sf } : s) }));
    } else {
      setForm(f => ({ ...f, subtasks: [...f.subtasks, { id: "st" + Date.now(), ...sf, createdAt: Date.now() }] }));
    }
    setEditingSubtask(null); setShowSubtaskModal(false);
  };
  const isLink = s => s && (s.startsWith("http://") || s.startsWith("https://"));
  const valid  = form.title.trim() && form.dueDate && form.clientId && form.assigneeIds.length > 0;
  const doneSubtasks = form.subtasks.filter(s => s.status === "done").length;

  // Calculate distributed hours per person per day
  const hoursPerPerson = form.hours && form.assigneeIds.length > 0 ? (parseFloat(form.hours) / form.assigneeIds.length).toFixed(1) : null;

  return (
    <>
      <Modal title={task ? "Editar tarea" : "Nueva tarea"} onClose={onClose} wide>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
          <div style={{ gridColumn: "1/-1" }}><Input label="Título" placeholder="Describe la tarea..." value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} /></div>
          <Select label="Cliente" value={form.clientId} onChange={e => setForm({ ...form, clientId: e.target.value, tagIds: [] })}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>

          {/* Multiple assignees */}
          <div style={{ marginBottom: 16 }}>
            <label className="tf-label">Asignar a</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {users.map(u => { const active = form.assigneeIds.includes(u.id); return (
                <button key={u.id} onClick={() => toggleAssignee(u.id)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", borderRadius: 20, border: `1.5px solid ${active ? u.color : "var(--line)"}`, background: active ? u.color + "15" : "transparent", cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: active ? 700 : 500, color: active ? u.color : "var(--tx3)", transition: "all 0.15s" }}>
                  <Avatar user={u} size={18} />{u.name}
                </button>
              ); })}
            </div>
            {form.assigneeIds.length === 0 && <p style={{ margin: "6px 0 0", fontSize: 11, color: "#e86c4a" }}>Seleccioná al menos una persona</p>}
          </div>

          <Input label="Fecha de inicio" type="date" value={form.startDate} onChange={e => setForm({ ...form, startDate: e.target.value })} />
          <Input label="Fecha límite" type="date" value={form.dueDate} onChange={e => setForm({ ...form, dueDate: e.target.value })} />

          <div style={{ marginBottom: 16 }}>
            <Input label="Horas estimadas (total)" type="number" min="0.5" max="200" step="0.5" placeholder="ej: 8" value={form.hours} onChange={e => setForm({ ...form, hours: e.target.value ? parseFloat(e.target.value) : "" })} />
            {hoursPerPerson && form.assigneeIds.length > 1 && <p style={{ margin: "-8px 0 0", fontSize: 11, color: "var(--tx3)" }}>~{hoursPerPerson}h por persona</p>}
          </div>

          <Select label="Prioridad" value={form.priority} onChange={e => setForm({ ...form, priority: e.target.value })}><option value="high">Alta</option><option value="medium">Media</option><option value="low">Baja</option></Select>
          <Select label="Estado" value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
            <option value="todo">Por hacer</option><option value="doing">En progreso</option><option value="blocked">Bloqueada</option><option value="done">Completado</option>
          </Select>
          {form.status === "blocked" && (
            <div style={{ gridColumn: "1/-1" }}>
              <Input label="¿Por qué está bloqueada?" placeholder="Ej: Esperando aprobación..." value={form.blockedReason} onChange={e => setForm({ ...form, blockedReason: e.target.value })} style={{ borderColor: "#e86c4a40", background: "var(--danger-bg)" }} />
            </div>
          )}
          <div style={{ gridColumn: "1/-1" }}><TagSelector clientId={form.clientId} tags={tags} selected={form.tagIds} onChange={handleTagChange} onDeleteTag={(id) => { setTags(p => p.filter(t => t.id !== id)); setForm(f => ({ ...f, tagIds: f.tagIds.filter(x => x !== id) })); }} /></div>
          <div style={{ gridColumn: "1/-1", marginBottom: 16 }}>
            <label className="tf-label">Notas o link</label>
            <textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} rows={2} placeholder="Comentario o link..." style={{ width: "100%", padding: "10px 12px", border: "1.5px solid var(--line)", borderRadius: 8, fontSize: 14, fontFamily: "inherit", outline: "none", resize: "vertical", boxSizing: "border-box", background: "var(--field)" }} />
            {isLink(form.notes.trim()) && <div style={{ marginTop: 4, fontSize: 12, color: "#3b6ef5" }}><a href={form.notes.trim()} target="_blank" rel="noreferrer" style={{ color: "#3b6ef5" }}>Abrir link</a></div>}
          </div>

          {/* Subtasks */}
          <div style={{ gridColumn: "1/-1" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <label className="tf-label">
                Subtareas {form.subtasks.length > 0 && <span style={{ color: "var(--tx3)", fontWeight: 400 }}>({doneSubtasks}/{form.subtasks.length})</span>}
              </label>
              <button onClick={() => { setEditingSubtask(null); setShowSubtaskModal(true); }} style={{ display: "flex", alignItems: "center", gap: 4, background: "none", border: "1.5px dashed var(--line-strong)", borderRadius: 20, padding: "3px 10px", fontSize: 12, color: "var(--tx3)", cursor: "pointer", fontFamily: "inherit" }}><Icon name="plus" size={12} /> Agregar</button>
            </div>
            {form.subtasks.length > 0 && (
              <div style={{ background: "var(--surface-2)", borderRadius: 10, overflow: "hidden", marginBottom: 8 }}>
                {form.subtasks.map(st => {
                  const assignee = users.find(u => u.id === st.assigneeId);
                  const s = statusMap[st.status] || statusMap.todo;
                  return (
                    <div key={st.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 14px", borderBottom: "1px solid var(--line)" }}>
                      <select value={st.status} onChange={e => setForm(f => ({ ...f, subtasks: f.subtasks.map(s => s.id === st.id ? { ...s, status: e.target.value } : s) }))}
                        style={{ fontSize: 11, border: "none", background: "transparent", cursor: "pointer", fontFamily: "inherit", color: s.color, fontWeight: 700, padding: 0, outline: "none" }}>
                        <option value="todo">○</option><option value="doing">◑</option><option value="done">●</option>
                      </select>
                      <span style={{ flex: 1, fontSize: 13, textDecoration: st.status === "done" ? "line-through" : "none", color: st.status === "done" ? "var(--tx3)" : "var(--tx)" }}>{st.title}</span>
                      <span style={{ fontSize: 11, color: "var(--tx4)" }}>{fmtDay(st.dueDate)}</span>
                      {assignee && <Avatar user={assignee} size={20} />}
                      <button onClick={() => { setEditingSubtask(st); setShowSubtaskModal(true); }} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx4)", padding: 2 }}><Icon name="edit" size={12} /></button>
                      <button onClick={() => setForm(f => ({ ...f, subtasks: f.subtasks.filter(s => s.id !== st.id) }))} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx5)", padding: 2 }}><Icon name="trash" size={12} /></button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 4 }}>
          <Btn variant="secondary" onClick={onClose}>Cancelar</Btn>
          <Btn onClick={() => valid && onSave(form)} disabled={!valid}>{task ? "Guardar cambios" : "Crear tarea"}</Btn>
        </div>
      </Modal>
      {showSubtaskModal && <SubtaskModal subtask={editingSubtask} users={users} currentUser={currentUser} onSave={saveSubtask} onClose={() => { setEditingSubtask(null); setShowSubtaskModal(false); }} />}
    </>
  );
};

// ─── Task Row ─────────────────────────────────────────────────────────────────
const STATUS_ORDER = ["todo", "doing", "blocked", "done"];
const StatusSelect = ({ value, onChange, compact }) => {
  const st = statusMap[value] || statusMap.todo;
  return (
    <select value={value} onChange={e => onChange(e.target.value)} onClick={e => e.stopPropagation()} aria-label="Estado"
      className="tf-status-select" style={{ color: st.color, background: st.color + "1a", padding: compact ? "4px 8px" : "5px 10px" }}>
      {STATUS_ORDER.map(k => <option key={k} value={k}>{statusMap[k].label}</option>)}
    </select>
  );
};
const isUrl = (s) => typeof s === "string" && /^https?:\/\//.test(s.trim());

const TaskRow = ({ task, clients, users, tags, onEdit, onDelete, onStatusChange, showClient = true }) => {
  const client    = clients.find(c => c.id === task.clientId);
  const assignees = getAssigneeIds(task).map(id => users.find(u => u.id === id)).filter(Boolean);
  const p         = priorityMap[task.priority] || priorityMap.medium;
  const done      = task.status === "done";
  const dl        = dueLabel(task.dueDate);
  const taskTags  = (task.tagIds || []).map(id => tags.find(t => t.id === id)).filter(Boolean);
  const subtasks  = task.subtasks || [];
  const doneSub   = subtasks.filter(s => s.status === "done").length;
  return (
    <div className="tf-task-row" onClick={() => onEdit(task)}>
      <span className="tf-prio" style={{ background: p.color }} title={`Prioridad ${p.label.toLowerCase()}`} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="tf-row-title" style={{ textDecoration: done ? "line-through" : "none", color: done ? "var(--tx3)" : "var(--tx)" }}>{task.title}</div>
        <div className="tf-row-meta" style={{ flexWrap: "wrap", whiteSpace: "normal" }}>
          {showClient && client && <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><ClientDot client={client} size={7} />{client.name}</span>}
          {taskTags.map(tag => <TagChip key={tag.id} tag={tag} />)}
          {task.hours ? <span className="tf-meta-item"><Icon name="clock" size={11} />{task.hours}h</span> : null}
          {subtasks.length > 0 && <span className="tf-meta-item"><Icon name="tasks" size={11} />{doneSub}/{subtasks.length}</span>}
          {isUrl(task.notes) && <a href={task.notes.trim()} target="_blank" rel="noreferrer" className="tf-meta-item" style={{ color: "var(--accent)" }} onClick={e => e.stopPropagation()}><Icon name="link" size={11} />Link</a>}
        </div>
        {task.status === "blocked" && task.blockedReason && <div className="tf-blocked-note"><Icon name="block" size={12} /> {task.blockedReason}</div>}
      </div>
      {!done && task.dueDate && <span className="tf-pill" style={{ color: dl.color, background: dl.bg }}>{dl.text}</span>}
      <div className="tf-avatars">{assignees.map(u => <Avatar key={u.id} user={u} size={24} />)}</div>
      <StatusSelect value={task.status} onChange={st => onStatusChange(task.id, st)} />
      <button onClick={e => { e.stopPropagation(); if (window.confirm(`¿Borrar la tarea "${task.title}"?`)) onDelete(task.id); }} className="tf-icon-btn tf-row-del" aria-label="Borrar tarea"><Icon name="trash" size={14} /></button>
    </div>
  );
};

// ─── Tablero (kanban) ─────────────────────────────────────────────────────────
// Columnas por estado; se arrastran las tarjetas para cambiar de estado.
const TaskBoard = ({ tasks, clients, users, tags, onEdit, onStatusChange, showClient = true }) => {
  const [dragId, setDragId] = useState(null);
  const [overCol, setOverCol] = useState(null);
  const byDate = (a, b) => (a.dueDate || "9").localeCompare(b.dueDate || "9");
  return (
    <div className="tf-board">
      {STATUS_ORDER.map(st => {
        const col = tasks.filter(t => t.status === st).sort(byDate);
        const meta = statusMap[st];
        return (
          <div key={st} className={`tf-col${overCol === st ? " over" : ""}`}
            onDragOver={e => { e.preventDefault(); setOverCol(st); }}
            onDragLeave={() => setOverCol(c => (c === st ? null : c))}
            onDrop={e => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain") || dragId; const t = tasks.find(x => x.id === id); if (t && t.status !== st) onStatusChange(id, st); setDragId(null); setOverCol(null); }}>
            <div className="tf-col-head">
              <span style={{ width: 8, height: 8, borderRadius: "50%", background: meta.color }} />
              <span>{meta.label}</span><span style={{ color: "var(--tx4)" }}>{col.length}</span>
            </div>
            {col.map(t => {
              const client = clients.find(c => c.id === t.clientId);
              const assignees = getAssigneeIds(t).map(id => users.find(u => u.id === id)).filter(Boolean);
              const dl = dueLabel(t.dueDate);
              const sub = t.subtasks || []; const doneSub = sub.filter(s => s.status === "done").length;
              const taskTags = (t.tagIds || []).map(id => tags.find(x => x.id === id)).filter(Boolean);
              return (
                <div key={t.id} className={`tf-kcard${dragId === t.id ? " dragging" : ""}`} draggable
                  onDragStart={e => { e.dataTransfer.setData("text/plain", t.id); e.dataTransfer.effectAllowed = "move"; setDragId(t.id); }}
                  onDragEnd={() => { setDragId(null); setOverCol(null); }}
                  onClick={() => onEdit(t)} tabIndex={0} onKeyDown={e => e.key === "Enter" && onEdit(t)}>
                  {showClient && client && <div className="tf-row-meta" style={{ marginTop: 0, marginBottom: 6 }}><ClientDot client={client} size={7} />{client.name}</div>}
                  <div style={{ fontSize: 14, fontWeight: 500, lineHeight: 1.35, color: st === "done" ? "var(--tx3)" : "var(--tx)" }}>{t.title}</div>
                  {t.status === "blocked" && t.blockedReason && <div className="tf-blocked-note" style={{ marginTop: 8 }}><Icon name="block" size={12} /> {t.blockedReason}</div>}
                  {taskTags.length > 0 && <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 8 }}>{taskTags.map(tag => <TagChip key={tag.id} tag={tag} />)}</div>}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
                    {st !== "done" && t.dueDate && <span className="tf-pill" style={{ color: dl.color, background: dl.bg }}>{dl.text}</span>}
                    {sub.length > 0 && <span className="tf-meta-item"><Icon name="tasks" size={11} />{doneSub}/{sub.length}</span>}
                    <div className="tf-avatars" style={{ marginLeft: "auto" }}>{assignees.map(u => <Avatar key={u.id} user={u} size={22} />)}</div>
                  </div>
                </div>
              );
            })}
            {col.length === 0 && <div className="tf-col-empty">Soltá una tarea acá</div>}
          </div>
        );
      })}
    </div>
  );
};

// Selector Lista / Tablero
const ViewToggle = ({ value, onChange }) => (
  <div className="tf-seg" role="tablist" aria-label="Vista">
    {[["list", "Lista", "tasks"], ["board", "Tablero", "board"]].map(([v, label, icon]) => (
      <button key={v} role="tab" aria-selected={value === v} className={value === v ? "on" : ""} onClick={() => onChange(v)}><Icon name={icon} size={14} />{label}</button>
    ))}
  </div>
);
// Fila de filtros tipo "chip"
const Chips = ({ options, value, onChange }) => (
  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
    {options.map(o => {
      const on = value === o.value;
      return <button key={o.value} onClick={() => onChange(on && o.value !== "all" ? "all" : o.value)} className={`tf-chip-filter${on ? " on" : ""}`}
        style={o.color && !on ? { color: o.color } : o.color && on ? { background: o.color, borderColor: o.color, color: "#fff" } : undefined}>{o.label}{o.count != null && <span style={{ opacity: .55, marginLeft: 6 }}>{o.count}</span>}</button>;
    })}
  </div>
);

// ─── Activity Feed ────────────────────────────────────────────────────────────
const ACTIVITY_ICON = { task_created: "plus", task_status: "tasks", task_blocked: "block", subtask_added: "subtask", meeting_created: "meeting", action_converted: "convert", client_status: "clients" };
const ActivityFeed = ({ events, users, clients, limit }) => {
  const shown = limit ? events.slice(0, limit) : events;
  if (shown.length === 0) return <Empty>Sin actividad registrada aún.</Empty>;
  return (
    <div>
      {shown.map(ev => {
        const user = users.find(u => u.id === ev.userId);
        const client = ev.meta?.clientId ? clients.find(c => c.id === ev.meta.clientId) : null;
        return (
          <div key={ev.id} style={{ display: "flex", gap: 12, alignItems: "flex-start", padding: "10px 0", borderBottom: "1px solid var(--line-soft)" }}>
            <div style={{ width: 28, height: 28, borderRadius: 8, background: "var(--surface-2)", color: "var(--tx3)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <Icon name={ACTIVITY_ICON[ev.type] || "activity"} size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 1.45 }}>
              <span style={{ color: "var(--tx2)" }}>{user && <strong style={{ color: "var(--tx)", fontWeight: 600 }}>{user.name}</strong>} {ev.description}</span>
              <div style={{ fontSize: 12, color: "var(--tx4)", marginTop: 2 }}>{fmtTime(ev.timestamp)}{client ? ` · ${client.name}` : ""}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

// ─── Meeting Card ─────────────────────────────────────────────────────────────
const MeetingCard = ({ meeting, clients, users, onEdit, onDelete, onConvertAction, onToggleAction, compact }) => {
  const client = clients.find(c => c.id === meeting.clientId);
  const parts  = (meeting.participants || []).map(id => users.find(u => u.id === id)).filter(Boolean);
  const [expanded, setExpanded] = useState(false);
  const [convertingIdx, setConvertingIdx] = useState(null);
  const actionItems = (meeting.actionItems || []).map(ai => typeof ai === "string" ? { text: ai, converted: false, checked: false } : { checked: false, ...ai });

  return (
    <div style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden" }}>
      <div style={{ padding: compact ? "14px 16px" : "18px 20px" }}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: compact ? 13 : 14, fontWeight: 700, marginBottom: 3 }}>{meeting.title}</div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {client && <span style={{ fontSize: 11, color: client.color, fontWeight: 600, background: client.color + "15", padding: "1px 6px", borderRadius: 4 }}>{client.name}</span>}
              <span style={{ fontSize: 11, color: "var(--tx3)" }}>{fmtDay(meeting.date)}</span>
              {parts.length > 0 && <div style={{ display: "flex", gap: 2 }}>{parts.map(u => <span key={u.id}><Avatar user={u} size={18} /></span>)}</div>}
            </div>
          </div>
          {!compact && (
            <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
              <button onClick={() => onEdit(meeting)} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx4)", padding: 3 }}><Icon name="edit" size={13} /></button>
              <button onClick={() => onDelete(meeting.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx5)", padding: 3 }}><Icon name="trash" size={13} /></button>
            </div>
          )}
        </div>
        {meeting.body && (expanded && !compact
          ? <div style={{ margin: "8px 0" }}><RichView doc={meeting.bodyDoc} text={meeting.body} /></div>
          : <p style={{ margin: "8px 0", fontSize: 14, color: "var(--tx2)", lineHeight: 1.55, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", whiteSpace: "pre-line" }}>{meeting.body}</p>)}
        {!compact && actionItems.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "var(--tx3)", marginBottom: 8 }}>Action items</div>
            {actionItems.map((item, i) => {
              const done = item.checked || item.converted;
              return (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, padding: "6px 10px", background: done ? "var(--ok-bg)" : "var(--field)", borderRadius: 8, border: "1px solid", borderColor: done ? "#3db88a30" : "var(--line)" }}>
                  <button onClick={() => onToggleAction && onToggleAction(meeting.id, i)} style={{ width: 16, height: 16, borderRadius: 4, border: `1.5px solid ${done ? "#3db88a" : "var(--line-strong)"}`, background: done ? "#3db88a" : "transparent", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 10, cursor: "pointer", padding: 0 }}>
                    {done ? "✓" : ""}
                  </button>
                  <span style={{ flex: 1, fontSize: 13, color: done ? "var(--tx3)" : "var(--tx2)", textDecoration: done ? "line-through" : "none" }}>{item.text}</span>
                  {!done && convertingIdx !== i && (
                    <button onClick={() => setConvertingIdx(i)} title="Convertir en tarea" style={{ display: "flex", alignItems: "center", gap: 4, background: "none", border: "1.5px solid #3b6ef530", borderRadius: 6, padding: "3px 8px", fontSize: 11, color: "#3b6ef5", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>
                      <Icon name="convert" size={11} /> Crear tarea
                    </button>
                  )}
                  {convertingIdx === i && (
                    <ConvertActionModal item={item.text} clients={clients} users={users} meeting={meeting}
                      onSave={(taskData) => { onConvertAction(meeting.id, i, taskData); setConvertingIdx(null); }}
                      onClose={() => setConvertingIdx(null)} />
                  )}
                  {item.converted && !item.checked && <span style={{ fontSize: 11, color: "#3db88a", fontWeight: 600 }}>✓ Creada</span>}
                </div>
              );
            })}
          </div>
        )}
        {!compact && (meeting.body?.length > 100 || meeting.body?.includes("\n") || actionItems.length > 2) && (
          <button onClick={() => setExpanded(e => !e)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "#3b6ef5", padding: "4px 0", fontFamily: "inherit", fontWeight: 600 }}>{expanded ? "Ver menos" : "Ver más"}</button>
        )}
      </div>
    </div>
  );
};

// ─── Convert Action Modal ─────────────────────────────────────────────────────
const ConvertActionModal = ({ item, clients, users, meeting, onSave, onClose }) => {
  const [form, setForm] = useState({ title: item, clientId: meeting.clientId, assigneeId: users[0]?.id || "", dueDate: "", priority: "medium" });
  const valid = form.title.trim() && form.dueDate;
  return (
    <Modal title="Convertir en tarea" onClose={onClose}>
      <p style={{ fontSize: 13, color: "var(--tx3)", marginTop: 0 }}>Se creará una tarea a partir de este action item.</p>
      <Input label="Título" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} />
      <Select label="Cliente" value={form.clientId} onChange={e => setForm({ ...form, clientId: e.target.value })}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
      <Select label="Asignar a" value={form.assigneeId} onChange={e => setForm({ ...form, assigneeId: e.target.value })}>{users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</Select>
      <Input label="Fecha límite" type="date" value={form.dueDate} onChange={e => setForm({ ...form, dueDate: e.target.value })} />
      <Select label="Prioridad" value={form.priority} onChange={e => setForm({ ...form, priority: e.target.value })}><option value="high">Alta</option><option value="medium">Media</option><option value="low">Baja</option></Select>
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        <Btn variant="secondary" onClick={onClose}>Cancelar</Btn>
        <Btn onClick={() => valid && onSave({ ...form, assigneeIds: [form.assigneeId] })} disabled={!valid}>Crear tarea</Btn>
      </div>
    </Modal>
  );
};

// ─── Meeting Modal ────────────────────────────────────────────────────────────
const MeetingModal = ({ meeting, clients, users, onSave, onClose }) => {
  const today = toYMD(new Date());
  const normalizeItems = (items) => (items || []).map(ai => typeof ai === "string" ? { text: ai, converted: false } : ai);
  const [form, setForm] = useState({
    title: meeting?.title || "", clientId: meeting?.clientId || clients[0]?.id || "",
    date: meeting?.date || today, participants: meeting?.participants || [],
    body: meeting?.body || "", bodyDoc: meeting?.bodyDoc || null, actionItems: normalizeItems(meeting?.actionItems) || [{ text: "", converted: false }],
  });
  const toggleP = (id) => setForm(f => ({ ...f, participants: f.participants.includes(id) ? f.participants.filter(x => x !== id) : [...f.participants, id] }));
  const updateAction = (i, val) => { const a = [...form.actionItems]; a[i] = { ...a[i], text: val }; setForm(f => ({ ...f, actionItems: a })); };
  const valid = form.title.trim() && form.date && form.clientId;
  return (
    <Modal title={meeting ? "Editar reunión" : "Nueva reunión"} onClose={onClose} wide>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
        <div style={{ gridColumn: "1/-1" }}><Input label="Título" placeholder="Ej: Kick-off identidad visual" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} /></div>
        <Select label="Cliente" value={form.clientId} onChange={e => setForm({ ...form, clientId: e.target.value })}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
        <Input label="Fecha" type="date" value={form.date} onChange={e => setForm({ ...form, date: e.target.value })} />
      </div>
      <div style={{ marginBottom: 16 }}>
        <label className="tf-label">Participantes</label>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {users.map(u => { const active = form.participants.includes(u.id); return <button key={u.id} onClick={() => toggleP(u.id)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 12px", borderRadius: 20, border: `1.5px solid ${active ? u.color : "var(--line)"}`, background: active ? u.color + "15" : "transparent", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: active ? 700 : 500, color: active ? u.color : "var(--tx3)", transition: "all 0.15s" }}><Avatar user={u} size={20} />{u.name}</button>; })}
        </div>
      </div>
      <RichEditor label="Notas de la reunión" doc={form.bodyDoc} text={form.body} onChange={({ doc, text }) => setForm(f => ({ ...f, bodyDoc: doc, body: text }))} placeholder="Decisiones, comentarios, ideas… (# título, - lista, [] checklist)" />
      <div style={{ marginBottom: 20 }}>
        <label className="tf-label">Action items</label>
        {form.actionItems.map((item, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <div style={{ width: 16, height: 16, borderRadius: 4, border: "1.5px solid var(--line-strong)", flexShrink: 0 }} />
            <input value={item.text} onChange={e => updateAction(i, e.target.value)} placeholder={`Acción ${i + 1}...`}
              style={{ flex: 1, border: "1.5px solid var(--line)", borderRadius: 8, padding: "8px 12px", fontSize: 13, fontFamily: "inherit", outline: "none", background: "var(--field)" }}
              onFocus={e => e.target.style.borderColor = "var(--accent)"} onBlur={e => e.target.style.borderColor = "var(--line)"} />
            {form.actionItems.length > 1 && <button onClick={() => setForm(f => ({ ...f, actionItems: f.actionItems.filter((_, idx) => idx !== i) }))} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx5)", padding: 2 }}><Icon name="x" size={14} /></button>}
          </div>
        ))}
        <button onClick={() => setForm(f => ({ ...f, actionItems: [...f.actionItems, { text: "", converted: false }] }))} style={{ display: "flex", alignItems: "center", gap: 4, background: "none", border: "1.5px dashed var(--line-strong)", borderRadius: 8, padding: "6px 14px", fontSize: 12, color: "var(--tx3)", cursor: "pointer", fontFamily: "inherit", marginTop: 4 }}>
          <Icon name="plus" size={12} /> Agregar acción
        </button>
      </div>
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        <Btn variant="secondary" onClick={onClose}>Cancelar</Btn>
        <Btn onClick={() => valid && onSave({ ...form, actionItems: form.actionItems.filter(a => a.text.trim()) })} disabled={!valid}>{meeting ? "Guardar" : "Crear reunión"}</Btn>
      </div>
    </Modal>
  );
};

// ─── Login ────────────────────────────────────────────────────────────────────
// Portada al estilo de las presentaciones de Nista: logo grande + frase, formulario a la derecha
const AuthCard = ({ subtitle, children }) => (
  <div className="tf-auth">
    <div className="tf-auth-brand">
      <NistaLogo height={72} />
      <p style={{ margin: "28px 0 0", fontSize: 26, lineHeight: 1.25, fontWeight: 500, letterSpacing: "-0.02em", maxWidth: 320 }}>
        TeamFlow<span style={{ color: "var(--tx4)" }}> — el centro de operaciones del estudio.</span>
      </p>
    </div>
    <div className="tf-auth-card">
      <h1 style={{ margin: "0 0 4px", fontSize: 24, fontWeight: 600 }}>{subtitle}</h1>
      <p style={{ margin: "0 0 28px", fontSize: 13, color: "var(--tx3)" }}>Acceso solo para el equipo de Nista.</p>
      {children}
    </div>
  </div>
);

const ALLOW_EMAIL_RESET = false;

const LoginScreen = () => {
  const [mode, setMode]         = useState("login"); // login | forgot
  const [email, setEmail]       = useState("");
  const [password, setPassword] = useState("");
  const [error, setError]       = useState("");
  const [info, setInfo]         = useState("");
  const [busy, setBusy]         = useState(false);

  const login = async () => {
    if (!email.trim() || !password) return;
    setBusy(true); setError("");
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password });
    setBusy(false);
    if (error) setError(error.message.includes("Invalid") ? "Email o contraseña incorrectos" : "No se pudo ingresar: " + error.message);
  };
  const forgot = async () => {
    if (!email.trim()) { setError("Escribí tu email"); return; }
    setBusy(true); setError("");
    await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: window.location.origin });
    setBusy(false);
    setInfo("Si el email está registrado, te llegó un link para crear una contraseña nueva.");
  };

  return (
    <AuthCard subtitle={mode === "login" ? "Ingresar" : "Recuperar contraseña"}>
      <Input label="Email" type="email" autoComplete="email" placeholder="nombre@nistaestudio.com" value={email} onChange={e => { setEmail(e.target.value); setError(""); }} />
      {mode === "login" && <Input label="Contraseña" type="password" autoComplete="current-password" placeholder="••••••••" value={password} onChange={e => { setPassword(e.target.value); setError(""); }} onKeyDown={e => e.key === "Enter" && login()} />}
      {error && <p style={{ color: "#e86c4a", fontSize: 13, margin: "-8px 0 12px" }}>{error}</p>}
      {info && <p style={{ color: "#3db88a", fontSize: 13, margin: "-8px 0 12px" }}>{info}</p>}
      {mode === "login"
        ? <Btn onClick={login} disabled={busy} style={{ width: "100%", padding: "12px", fontSize: 14, marginTop: 4 }}>{busy ? "Ingresando…" : "Ingresar"}</Btn>
        : <Btn onClick={forgot} disabled={busy} style={{ width: "100%", padding: "12px", fontSize: 14, marginTop: 4 }}>{busy ? "Enviando…" : "Enviarme el link"}</Btn>}
      {/* Supabase no manda emails al equipo hasta configurar un servidor de email propio (SMTP).
          Cuando esté configurado, cambiar ALLOW_EMAIL_RESET a true para habilitar la recuperación por email. */}
      <button onClick={() => { if (ALLOW_EMAIL_RESET) { setMode(mode === "login" ? "forgot" : "login"); setError(""); setInfo(""); } else setInfo("Pedile a un administrador que te asigne una contraseña nueva."); }} style={{ display: "block", margin: "16px auto 0", background: "none", border: "none", color: "var(--tx3)", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>
        {mode === "login" ? "¿Olvidaste tu contraseña?" : "← Volver a ingresar"}
      </button>
    </AuthCard>
  );
};

// Formulario de contraseña nueva (recuperación y "Cambiar contraseña")
const PasswordForm = ({ onDone, onCancel }) => {
  const [pw, setPw] = useState(""); const [pw2, setPw2] = useState("");
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const save = async () => {
    if (pw.length < 10) { setError("Usá al menos 10 caracteres."); return; }
    if (pw !== pw2)     { setError("Las contraseñas no coinciden."); return; }
    setBusy(true); setError("");
    const { error } = await supabase.auth.updateUser({ password: pw });
    setBusy(false);
    if (error) setError(error.message); else onDone();
  };
  return (
    <>
      <Input label="Contraseña nueva" type="password" autoComplete="new-password" value={pw} onChange={e => { setPw(e.target.value); setError(""); }} />
      <Input label="Repetir contraseña" type="password" autoComplete="new-password" value={pw2} onChange={e => { setPw2(e.target.value); setError(""); }} onKeyDown={e => e.key === "Enter" && save()} />
      {error && <p style={{ color: "#e86c4a", fontSize: 13, margin: "-8px 0 12px" }}>{error}</p>}
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        {onCancel && <Btn variant="secondary" onClick={onCancel}>Cancelar</Btn>}
        <Btn onClick={save} disabled={busy}>{busy ? "Guardando…" : "Guardar contraseña"}</Btn>
      </div>
    </>
  );
};

// ─── Vista pública (link compartido con el cliente) ───────────────────────────
// Solo recibe lo que devuelve la función get_public_client de la base: nunca el resto de los datos.
const PublicView = ({ token }) => {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  useEffect(() => {
    supabase.rpc("get_public_client", { token })
      .then(({ data, error }) => setState({ loading: false, data, error }));
  }, [token]);
  const shell = (children) => (
    <div style={{ minHeight: "100vh", background: "var(--bg)", fontFamily: "var(--font)", color: "var(--tx)" }}>
      <div style={{ padding: "32px 20px", maxWidth: 860, margin: "0 auto" }}>{children}</div>
    </div>
  );
  if (state.loading) return shell(<p style={{ color: "var(--tx3)" }}>Cargando…</p>);
  if (state.error || !state.data) return shell(<p style={{ color: "var(--tx3)" }}>Este link no existe o fue revocado.</p>);
  const c = state.data;
  const typeMap = { post: { label: "Post", color: "#3b6ef5" }, reel: { label: "Reel", color: "#e86c4a" }, story: { label: "Story", color: "#f0a030" }, campana: { label: "Campaña", color: "#a855f7" }, otro: { label: "Otro", color: "#64748b" } };
  return shell(<>
    <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 32 }}>
      {c.logo ? <img src={c.logo} alt="" style={{ width: 48, height: 48, borderRadius: 12, objectFit: "cover" }} />
        : <div style={{ width: 48, height: 48, borderRadius: 12, background: c.color || "#3b6ef5", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 700, fontSize: 18 }}>{c.initials}</div>}
      <div><h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, fontFamily: "var(--font)" }}>{c.name}</h1><p style={{ margin: 0, fontSize: 13, color: "var(--tx3)" }}>Vista compartida — solo lectura</p></div>
    </div>
    <h3 style={{ fontSize: 17, fontWeight: 600, marginBottom: 12 }}>Tareas activas</h3>
    {c.tasks.length === 0 && <p style={{ color: "var(--tx3)", fontSize: 13 }}>Sin tareas activas.</p>}
    {c.tasks.length > 0 && (
      <div style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden", marginBottom: 32 }}>
        {c.tasks.map(t => {
          const st = statusMap[t.status] || statusMap.todo; const pr = priorityMap[t.priority] || priorityMap.medium;
          return (
            <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 20px", borderBottom: "1px solid var(--line-soft)" }}>
              <div style={{ width: 8, height: 8, borderRadius: "50%", background: pr.color, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 13, fontWeight: 600 }}>{t.title}</div><div style={{ fontSize: 11, color: "var(--tx3)" }}>Vence: {t.dueDate}</div></div>
              <span style={{ fontSize: 11, fontWeight: 600, color: st.color, background: st.color + "15", padding: "2px 8px", borderRadius: 20 }}>{st.label}</span>
            </div>
          );
        })}
      </div>
    )}
    {c.pages.length > 0 && <>
      <h3 style={{ fontSize: 17, fontWeight: 600, marginBottom: 12 }}>Contenido</h3>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(240px,1fr))", gap: 14 }}>
        {c.pages.map(p => { const tp = typeMap[p.type] || typeMap.otro; return (
          <div key={p.id} style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden" }}>
            <div style={{ height: 4, background: tp.color }} />
            <div style={{ padding: 16 }}><span style={{ fontSize: 10, fontWeight: 700, color: tp.color, background: tp.color + "15", padding: "2px 8px", borderRadius: 20 }}>{tp.label}</span><div style={{ fontWeight: 700, fontSize: 14, marginTop: 6 }}>{p.title}</div>{p.content && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--tx2)", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{p.content}</p>}</div>
          </div>
        ); })}
      </div>
    </>}
  </>);
};

// ─── Dashboard ────────────────────────────────────────────────────────────────
const fmtDay = (ymd) => ymd ? parseYMD(ymd).toLocaleDateString("es-AR", { day: "numeric", month: "short" }) : "";
const greeting = () => { const h = new Date().getHours(); return h < 12 ? "Buen día" : h < 20 ? "Buenas tardes" : "Buenas noches"; };
const parseYMD = (str) => { const [y, m, d] = (str || "").split("-").map(Number); return new Date(y, (m || 1) - 1, d || 1); };
// Días entre hoy y una fecha YYYY-MM-DD, en hora local (evita el corrimiento de UTC)
const daysUntil = (ymd) => Math.round((parseYMD(ymd) - parseYMD(toYMD(new Date()))) / 86400000);
const dueLabel = (ymd) => {
  const diff = daysUntil(ymd);
  if (diff < 0)   return { text: diff === -1 ? "Venció ayer" : `Venció hace ${-diff} días`, color: "#e5533d", bg: "var(--danger-bg)" };
  if (diff === 0) return { text: "Hoy",    color: "#e5533d", bg: "var(--danger-bg)" };
  if (diff === 1) return { text: "Mañana", color: "#c77a12", bg: "var(--warn-bg)" };
  if (diff <= 7)  return { text: `En ${diff} días`, color: "var(--tx2)", bg: "var(--surface-2)" };
  return { text: parseYMD(ymd).toLocaleDateString("es-AR", { day: "numeric", month: "short" }), color: "var(--tx3)", bg: "var(--surface-2)" };
};
// Flujo de una pieza de contenido. Las piezas viejas (sin estado) cuentan como "En producción".
const CONTENT_STATUS = {
  idea:       { label: "Idea",          color: "#8d93a0" },
  production: { label: "En producción", color: "#3b6ef5" },
  review:     { label: "Para aprobar",  color: "#e8912d" },
  scheduled:  { label: "Programado",    color: "#a855f7" },
  release:    { label: "Para liberar",  color: "#0ea5e9" }, // solo reels de prueba: ya se publicó para no seguidores
  published:  { label: "Publicado",     color: "#16a34a" },
};
const CONTENT_FLOW = Object.keys(CONTENT_STATUS);
// Un reel de prueba se publica primero solo para no seguidores y después se libera a todos.
const flowFor = (p) => (p?.trial ? CONTENT_FLOW : CONTENT_FLOW.filter(k => k !== "release"));
const statusLabel = (p, st = contentStatus(p)) => (p?.trial && st === "published" ? "Liberado" : CONTENT_STATUS[st].label);
const addDays = (ymd, n) => { const d = parseYMD(ymd); d.setDate(d.getDate() + n); return toYMD(d); };
// Próxima acción concreta sobre la pieza: qué hay que hacer, para cuándo y a qué estado pasa
const pieceAction = (p) => {
  const st = contentStatus(p);
  if (st === "published") return null;
  if (p.trial && st === "release") return { verb: "Liberar", date: p.releaseDate || p.date, next: "published", done: "liberó" };
  if (p.trial) return { verb: "Publicar prueba", date: p.date, next: "release", done: "publicó la prueba de" };
  return { verb: "Publicar", date: p.date, next: "published", done: "publicó" };
};
// Eventos de calendario de una pieza (un reel de prueba tiene dos: la prueba y la liberación)
const pieceEvents = (p) => {
  const tp = CONTENT_TYPES[p.type] || CONTENT_TYPES.otro; const st = contentStatus(p);
  if (!p.trial) return p.date ? [{ id: p.id, date: p.date, label: tp.label, color: tp.color, done: st === "published" }] : [];
  return [
    p.date && { id: p.id + "-t", date: p.date, label: "Prueba", color: tp.color, done: st === "release" || st === "published" },
    (p.releaseDate || p.date) && { id: p.id + "-l", date: p.releaseDate || p.date, label: "Liberar", color: "#0ea5e9", done: st === "published" },
  ].filter(Boolean);
};
const contentStatus = (p) => (CONTENT_STATUS[p?.status] ? p.status : "production");
const isPublished = (p) => p?.status === "published";
const ContentStatusSelect = ({ value, onChange, piece }) => {
  const st = CONTENT_STATUS[value] || CONTENT_STATUS.production;
  return (
    <select value={value} onChange={e => onChange(e.target.value)} onClick={e => e.stopPropagation()} aria-label="Estado de la pieza"
      className="tf-status-select" style={{ color: st.color, background: st.color + "1a", padding: "5px 10px" }}>
      {flowFor(piece).map(k => <option key={k} value={k}>{statusLabel(piece, k)}</option>)}
    </select>
  );
};
const CONTENT_TYPES = { post: { label: "Post", color: "#3b6ef5" }, reel: { label: "Reel", color: "#e86c4a" }, story: { label: "Story", color: "#f0a030" }, campana: { label: "Campaña", color: "#a855f7" }, otro: { label: "Otro", color: "#64748b" } };

// Bloque con título de sección al estilo Nista (título fuerte + dato gris)
const Section = ({ title, meta, action, children, style }) => (
  <section className="tf-card" style={{ padding: "22px 24px", ...style }}>
    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, marginBottom: 14 }}>
      <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{title}{meta != null && <span style={{ color: "var(--tx4)", fontWeight: 500 }}> {meta}</span>}</h3>
      {action}
    </div>
    {children}
  </section>
);
const LinkBtn = ({ children, onClick }) => (
  <button onClick={onClick} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 13, color: "var(--tx3)", display: "flex", alignItems: "center", gap: 4 }}>{children} <Icon name="arrow" size={13} /></button>
);
const Empty = ({ children }) => <p style={{ margin: "4px 0 2px", color: "var(--tx3)", fontSize: 14 }}>{children}</p>;
const ClientDot = ({ client, size = 8 }) => <span style={{ width: size, height: size, borderRadius: "50%", background: client?.color || "var(--tx4)", flexShrink: 0, display: "inline-block" }} />;

const Dashboard = ({ tasks, setTasks, clients, users, tags, setTags, pages, setPages, meetings, activity, setActiveSection, openClient, currentUser, addActivity }) => {
  const today = toYMD(new Date());
  const [editingTask, setEditingTask] = useState(null);
  const [quick, setQuick] = useState("");
  const activeClients = clients.filter(c => (c.status || "active") === "active");
  const [quickClient, setQuickClient] = useState("");
  const qc = quickClient || activeClients[0]?.id || clients[0]?.id || "";
  const clientOf = (id) => clients.find(c => c.id === id);
  const open = tasks.filter(t => t.status !== "done");

  // Mi día: lo mío que vence hoy o está atrasado (lo bloqueado va en "Esperando al cliente")
  const myDay = open.filter(t => getAssigneeIds(t).includes(currentUser.id) && t.status !== "blocked" && t.dueDate && t.dueDate <= today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const myNext = open.filter(t => getAssigneeIds(t).includes(currentUser.id) && t.status !== "blocked" && t.dueDate > today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate)).slice(0, 3);

  // Contenido mío: piezas sin publicar cuya fecha de publicación es hoy o ya pasó
  const myPieces = pages.filter(p => p.authorId === currentUser.id).map(p => ({ p, a: pieceAction(p) })).filter(x => x.a && x.a.date);
  const myContentToday = myPieces.filter(x => x.a.date <= today).sort((a, b) => a.a.date.localeCompare(b.a.date));
  const myContentNext  = myPieces.filter(x => x.a.date > today && daysUntil(x.a.date) <= 3).sort((a, b) => a.a.date.localeCompare(b.a.date));
  const advancePiece = (p) => {
    const a = pieceAction(p); if (!a) return;
    setPages(prev => prev.map(x => x.id === p.id ? { ...x, status: a.next } : x));
    addActivity(createEvent("task_status", `${a.done} "${p.title}"`, currentUser.id, { clientId: p.clientId }));
  };

  // Esperando al cliente: bloqueadas, las más viejas primero
  const waiting = open.filter(t => t.status === "blocked")
    .map(t => ({ ...t, waitDays: t.blockedAt ? Math.max(0, Math.floor((Date.now() - t.blockedAt) / 86400000)) : null }))
    .sort((a, b) => (b.waitDays ?? -1) - (a.waitDays ?? -1));

  // Esta semana: entregas (tareas) y publicaciones (contenido) de lunes a domingo
  const { monday } = getWeekBounds(0);
  const week = Array.from({ length: 7 }, (_, i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return d; });
  const weekKeys = week.map(toYMD);
  const weekTasks = open.filter(t => weekKeys.includes(t.dueDate));
  const weekPosts = pages.flatMap(p => pieceEvents(p).map(e => ({ ...e, p }))).filter(e => weekKeys.includes(e.date));
  const overdueCount = open.filter(t => t.dueDate < today).length;

  // Clientes sin movimiento en 14 días
  const lastTouch = (cid) => {
    const ts = [
      ...activity.filter(e => e.meta?.clientId === cid).map(e => e.timestamp),
      ...tasks.filter(t => t.clientId === cid).flatMap(t => [t.createdAt, t.doneAt, t.blockedAt]),
      ...meetings.filter(m => m.clientId === cid).map(m => parseYMD(m.date).getTime()),
      ...pages.filter(p => p.clientId === cid && p.date <= today).map(p => parseYMD(p.date).getTime()),
    ].filter(Boolean);
    return ts.length ? Math.max(...ts) : null;
  };
  const stale = activeClients.map(c => ({ c, last: lastTouch(c.id) }))
    .map(x => ({ ...x, days: x.last ? Math.floor((Date.now() - x.last) / 86400000) : null }))
    .filter(x => x.days === null || x.days >= 14)
    .sort((a, b) => (b.days ?? 9999) - (a.days ?? 9999));

  // Carga de la semana: horas de tareas abiertas que vencen esta semana, repartidas entre responsables
  const load = users.map(u => ({ u, h: weekTasks.filter(t => getAssigneeIds(t).includes(u.id)).reduce((s, t) => s + (parseFloat(t.hours) || 0) / Math.max(1, getAssigneeIds(t).length), 0) }));
  const loadColor = (h) => h <= 24 ? "var(--tx)" : h <= 35 ? "#e8912d" : "#e5533d";

  const addQuick = () => {
    const title = quick.trim(); if (!title || !qc) return;
    setTasks(p => [...p, { id: "t" + Date.now(), clientId: qc, title, assigneeIds: [currentUser.id], startDate: "", dueDate: today, priority: "medium", status: "todo", tagIds: [], hours: "", notes: "", blockedReason: "", subtasks: [], createdAt: Date.now() }]);
    addActivity(createEvent("task_created", `creó la tarea "${title}"`, currentUser.id, { clientId: qc }));
    setQuick("");
  };
  const markDone = (t) => {
    setTasks(p => p.map(x => x.id === t.id ? { ...x, status: "done" } : x));
    addActivity(createEvent("task_status", `completó "${t.title}"`, currentUser.id, { clientId: t.clientId }));
  };

  const ContentLine = ({ p, a }) => {
    const c = clientOf(p.clientId); const dl = dueLabel(a.date);
    const tp = CONTENT_TYPES[p.type] || CONTENT_TYPES.otro; const st = CONTENT_STATUS[contentStatus(p)];
    const notes = p.notes || []; const pend = notes.filter(n => !n.checked).length;
    return (
      <div className="tf-row">
        <button className="tf-check" onClick={() => advancePiece(p)} aria-label={`${a.verb}: "${p.title}" (marcar como hecho)`} title={`Marcar "${a.verb}" como hecho`} />
        <div style={{ flex: 1, minWidth: 0, cursor: "pointer" }} onClick={() => c && openClient(c.id, "contenido")}>
          <div className="tf-row-title"><span className="tf-verb">{a.verb}</span><span style={{ color: tp.color, fontWeight: 700, marginRight: 6 }}>{tp.label}{p.trial ? " de prueba" : ""}</span>{p.title}</div>
          <div className="tf-row-meta">
            <ClientDot client={c} size={7} /> {c?.name || "Sin cliente"}
            <span style={{ color: st.color }}>· {statusLabel(p)}</span>
            {notes.length > 0 && <span>· {pend === 0 ? "notas listas" : `${pend} ${pend === 1 ? "nota pendiente" : "notas pendientes"}`}</span>}
          </div>
        </div>
        <span className="tf-pill" style={{ color: dl.color, background: dl.bg }}>{dl.text}</span>
      </div>
    );
  };

  const TaskLine = ({ t, showCheck }) => {
    const c = clientOf(t.clientId); const dl = dueLabel(t.dueDate);
    return (
      <div className="tf-row">
        {showCheck && <button className="tf-check" onClick={() => markDone(t)} aria-label={`Marcar "${t.title}" como hecha`} title="Marcar como hecha" />}
        <div style={{ flex: 1, minWidth: 0, cursor: "pointer" }} onClick={() => setEditingTask(t)}>
          <div className="tf-row-title">{t.title}</div>
          <div className="tf-row-meta"><ClientDot client={c} size={7} /> {c?.name || "Sin cliente"}</div>
        </div>
        <span className="tf-pill" style={{ color: dl.color, background: dl.bg }}>{dl.text}</span>
      </div>
    );
  };

  return (
    <div>
      <PageHeader
        eyebrow={new Date().toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" }).replace(/^./, c => c.toUpperCase())}
        title={`${greeting()}, ${currentUser.name}`} />

      {/* Tarea rápida */}
      <div className="tf-quick">
        <Icon name="plus" size={16} />
        <input value={quick} onChange={e => setQuick(e.target.value)} onKeyDown={e => e.key === "Enter" && addQuick()}
          placeholder="Anotá una tarea y apretá Enter…" aria-label="Nueva tarea rápida" />
        <select value={qc} onChange={e => setQuickClient(e.target.value)} aria-label="Cliente de la tarea">
          {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>

      <div className="tf-stats tf-stats-4">
        {[
          { n: "01", label: "Para hoy",              value: myDay.length + myContentToday.length },
          { n: "02", label: "Entregas esta semana",  value: weekTasks.length },
          { n: "03", label: "Esperando al cliente",  value: waiting.length, alert: "#e5533d" },
          { n: "04", label: "Vencidas del equipo",   value: overdueCount,  alert: "#e8912d" },
        ].map(s => (
          <div key={s.label} className="tf-stat">
            <div style={{ fontSize: 12, color: "var(--tx4)", fontWeight: 600, marginBottom: 18 }} className="tf-num">{s.n}</div>
            <div className="tf-stat-value" style={{ color: s.alert && s.value > 0 ? s.alert : "var(--tx)" }}>{s.value}</div>
            <div className="tf-stat-label">{s.label}</div>
          </div>
        ))}
      </div>

      <div className="tf-2col">
        <Section title="Mi día" meta={(myDay.length + myContentToday.length) || null}>
          {myDay.length + myContentToday.length === 0 && <Empty>Nada vence hoy. Buen momento para adelantar lo que viene.</Empty>}
          {myContentToday.length > 0 && <>
            <div className="tf-subhead" style={{ marginTop: 0 }}>Contenido</div>
            {myContentToday.map(({ p, a }) => <ContentLine key={p.id} p={p} a={a} />)}
          </>}
          {myDay.length > 0 && <>
            {myContentToday.length > 0 && <div className="tf-subhead">Tareas</div>}
            {myDay.map(t => <TaskLine key={t.id} t={t} showCheck />)}
          </>}
          {(myNext.length > 0 || myContentNext.length > 0) && <>
            <div className="tf-subhead">Próximo</div>
            {myContentNext.map(({ p, a }) => <ContentLine key={p.id} p={p} a={a} />)}
            {myNext.map(t => <TaskLine key={t.id} t={t} showCheck />)}
          </>}
        </Section>

        <Section title="Esperando al cliente" meta={waiting.length || null}>
          {waiting.length === 0 && <Empty>No hay nada trabado.</Empty>}
          {waiting.map(t => { const c = clientOf(t.clientId); return (
            <div key={t.id} className="tf-row" style={{ alignItems: "flex-start", cursor: "pointer" }} onClick={() => setEditingTask(t)}>
              <ClientDot client={c} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="tf-row-title">{t.title}</div>
                <div className="tf-row-meta">{c?.name}{t.blockedReason ? ` · ${t.blockedReason}` : ""}</div>
              </div>
              <span className="tf-pill" style={{ color: t.waitDays >= 5 ? "#e5533d" : "var(--tx2)", background: t.waitDays >= 5 ? "var(--danger-bg)" : "var(--surface-2)" }}>
                {t.waitDays == null ? "Bloqueada" : t.waitDays === 0 ? "Desde hoy" : `${t.waitDays} ${t.waitDays === 1 ? "día" : "días"}`}
              </span>
            </div>
          ); })}
        </Section>
      </div>

      <Section title="Esta semana en el estudio" meta={`${weekTasks.length} entregas · ${weekPosts.length} publicaciones`} style={{ marginTop: 16 }}
        action={<LinkBtn onClick={() => setActiveSection("calendar")}>Calendario</LinkBtn>}>
        <div className="tf-week">
          {week.map((d, i) => {
            const key = weekKeys[i]; const isToday = key === today;
            const dayTasks = weekTasks.filter(t => t.dueDate === key);
            const dayPosts = weekPosts.filter(p => p.date === key);
            return (
              <div key={key} className={`tf-day${isToday ? " today" : ""}`}>
                <div className="tf-day-head">
                  <span>{d.toLocaleDateString("es-AR", { weekday: "short" }).replace(".", "")}</span>
                  <span className="tf-num">{d.getDate()}</span>
                </div>
                {dayTasks.map(t => { const c = clientOf(t.clientId); return (
                  <button key={t.id} className="tf-chip" onClick={() => setEditingTask(t)} title={`${t.title} · ${c?.name || ""}`}>
                    <ClientDot client={c} size={6} /><span>{t.title}</span>
                  </button>
                ); })}
                {dayPosts.map(({ p, ...e }) => (
                  <button key={e.id} className="tf-chip" onClick={() => openClient(p.clientId, "contenido")} title={`${e.label}: ${p.title} · ${statusLabel(p)}`}
                    style={{ opacity: e.done ? .5 : 1, textDecoration: e.done ? "line-through" : "none" }}>
                    <span style={{ color: e.color, fontWeight: 700 }}>{e.label}</span><span>{p.title}</span>
                  </button>
                ))}
                {dayTasks.length + dayPosts.length === 0 && <div style={{ fontSize: 12, color: "var(--tx5)", padding: "4px 2px" }}>—</div>}
              </div>
            );
          })}
        </div>
      </Section>

      <div className="tf-bottom-row">
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Section title="Clientes sin movimiento" meta={stale.length || null}>
            {stale.length === 0 && <Empty>Todas las cuentas activas tuvieron movimiento en las últimas dos semanas.</Empty>}
            {stale.slice(0, 5).map(({ c, days }) => (
              <div key={c.id} className="tf-row">
                <ClientAvatar client={c} size={30} />
                <div style={{ flex: 1, minWidth: 0 }}><div className="tf-row-title">{c.name}</div><div className="tf-row-meta">{c.industry}</div></div>
                <span className="tf-pill" style={{ color: "var(--tx2)", background: "var(--surface-2)" }}>{days == null ? "Sin actividad" : `Hace ${days} días`}</span>
              </div>
            ))}
          </Section>
          <Section title="Carga de la semana" action={<LinkBtn onClick={() => setActiveSection("workload")}>Ver carga</LinkBtn>}>
            {load.map(({ u, h }) => (
              <div key={u.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 0" }}>
                <Avatar user={u} size={24} />
                <span style={{ width: 64, fontSize: 14 }}>{u.name}</span>
                <div style={{ flex: 1, height: 4, background: "var(--surface-2)", borderRadius: 4, overflow: "hidden" }}>
                  <div style={{ width: `${Math.min(100, (h / 40) * 100)}%`, height: "100%", background: loadColor(h), borderRadius: 4 }} />
                </div>
                <span className="tf-num" style={{ width: 44, textAlign: "right", fontSize: 13, color: "var(--tx2)" }}>{Math.round(h * 10) / 10}h</span>
              </div>
            ))}
          </Section>
        </div>
        <Section title="Actividad reciente" action={<LinkBtn onClick={() => setActiveSection("activity")}>Ver todo</LinkBtn>}>
          <ActivityFeed events={[...activity].sort((a, b) => b.timestamp - a.timestamp)} users={users} clients={clients} tasks={tasks} limit={7} />
        </Section>
      </div>

      {editingTask && (
        <TaskModal task={editingTask} clients={clients} users={users} tags={tags} setTags={setTags} currentUser={currentUser}
          onSave={form => { setTasks(prev => prev.map(t => t.id === editingTask.id ? { ...t, ...form } : t)); setEditingTask(null); }}
          onClose={() => setEditingTask(null)} />
      )}
    </div>
  );
};

// ─── Activity View ─────────────────────────────────────────────────────────────
const ActivityView = ({ activity, users, clients, tasks }) => {
  const sorted = [...activity].sort((a, b) => b.timestamp - a.timestamp);
  return (
    <div>
      <PageHeader eyebrow="Actividad" title="Qué pasó en el estudio" sub="Los últimos 200 movimientos del equipo." />
      <div style={{ background: "var(--surface)", borderRadius: 16, padding: "8px 24px" }}>
        <ActivityFeed events={sorted} users={users} clients={clients} tasks={tasks} />
      </div>
    </div>
  );
};

// ─── Clients View ─────────────────────────────────────────────────────────────
// Nista trabaja a veces como agencia de branding y a veces de contenido: cada cliente marca qué servicios tiene
const SERVICES = { branding: { label: "Branding" }, contenido: { label: "Contenido" } };
const ServicePills = ({ services = [] }) => services.length ? (
  <span style={{ display: "inline-flex", gap: 4 }}>{services.map(k => SERVICES[k] && <span key={k} className="tf-service">{SERVICES[k].label}</span>)}</span>
) : null;
const ServicePicker = ({ value = [], onChange }) => (
  <div style={{ marginBottom: 16 }}>
    <FieldLabel>Servicios</FieldLabel>
    <div className="tf-seg">
      {Object.entries(SERVICES).map(([k, v]) => { const on = value.includes(k); return (
        <button key={k} type="button" className={on ? "on" : ""} aria-pressed={on} onClick={() => onChange(on ? value.filter(x => x !== k) : [...value, k])}>{on && <Icon name="check" size={13} />}{v.label}</button>
      ); })}
    </div>
  </div>
);
const CLIENT_COLORS = ["#3b6ef5", "#e86c4a", "#3db88a", "#f0a030", "#a855f7", "#ec4899", "#0ea5e9", "#8a6d4f"];

const ClientsView = ({ clients, setClients, onDeleteClient, canManage, tasks, pages, meetings, openClient }) => {
  const [showModal, setShowModal] = useState(false);
  const [statusFilter, setStatusFilter] = useState("active");
  const [serviceFilter, setServiceFilter] = useState("all");
  const [q, setQ] = useState("");
  const emptyForm = () => ({ name: "", industry: "", since: new Date().getFullYear(), status: "active", services: [], color: CLIENT_COLORS[clients.length % CLIENT_COLORS.length] });
  const [form, setForm] = useState(emptyForm);
  const addClient = () => {
    if (!form.name.trim()) return;
    const initials = form.name.trim().split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join("");
    setClients([...clients, { id: "c" + Date.now(), name: form.name.trim(), industry: form.industry, color: form.color, initials, logo: null, status: form.status, services: form.services, since: parseInt(form.since) || null, createdAt: Date.now() }]);
    setForm(emptyForm()); setShowModal(false);
  };
  const count = (st) => clients.filter(c => st === "all" || (c.status || "active") === st).length;
  const filtered = clients
    .filter(c => statusFilter === "all" || (c.status || "active") === statusFilter)
    .filter(c => serviceFilter === "all" || (c.services || []).includes(serviceFilter))
    .filter(c => !q.trim() || (c.name + " " + (c.industry || "")).toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
  return (
    <div>
      <PageHeader eyebrow="Clientes" title="Cartera" muted={`${count("active")} activos`}
        action={canManage && <Btn onClick={() => { setForm(emptyForm()); setShowModal(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nuevo cliente</span></Btn>} />
      <div className="tf-toolbar">
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <div className="tf-seg">
            {[["active", "Activos"], ["paused", "En pausa"], ["closed", "Cerrados"], ["all", "Todos"]].map(([v, l]) =>
              <button key={v} className={statusFilter === v ? "on" : ""} onClick={() => setStatusFilter(v)}>{l} <span style={{ opacity: .5 }}>{count(v)}</span></button>)}
          </div>
          <div className="tf-seg">
            {[["all", "Todos los servicios"], ["branding", "Branding"], ["contenido", "Contenido"]].map(([v, l]) =>
              <button key={v} className={serviceFilter === v ? "on" : ""} onClick={() => setServiceFilter(v)}>{l}</button>)}
          </div>
        </div>
        <SearchBox value={q} onChange={setQ} placeholder="Buscar cliente" />
      </div>
      {filtered.length === 0 && <div className="tf-card" style={{ padding: 28 }}><Empty>No hay clientes con estos filtros.</Empty></div>}
      <div className="tf-client-grid">
        {filtered.map((c, i) => {
          const open   = tasks.filter(t => t.clientId === c.id && t.status !== "done").length;
          const blockedN = tasks.filter(t => t.clientId === c.id && t.status === "blocked").length;
          const cPages = pages.filter(p => p.clientId === c.id).length;
          const cMtgs  = meetings.filter(m => m.clientId === c.id).length;
          const cs     = clientStatusMap[c.status || "active"];
          return (
            <div key={c.id} className="tf-client-card" onClick={() => openClient(c.id)} tabIndex={0} onKeyDown={e => e.key === "Enter" && openClient(c.id)} style={{ opacity: c.status === "closed" ? 0.6 : 1 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 28 }}>
                <ClientAvatar client={c} size={44} />
                <span className="tf-num" style={{ fontSize: 13, color: "var(--tx4)", fontWeight: 600 }}>{String(i + 1).padStart(2, "0")}</span>
              </div>
              <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.02em", lineHeight: 1.2 }}>{c.name}</div>
              <div style={{ fontSize: 13, color: "var(--tx3)", marginTop: 4, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                {c.industry || "Sin rubro"}{c.since ? ` · desde ${c.since}` : ""}
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 14, flexWrap: "wrap", minHeight: 24 }}>
                <ServicePills services={c.services} />
                {(c.status || "active") !== "active" && <span className="tf-pill" style={{ color: cs.color, background: cs.color + "1a" }}>{cs.label}</span>}
              </div>
              <div className="tf-client-foot">
                <span><strong className="tf-num">{open}</strong> abiertas</span>
                {blockedN > 0 && <span style={{ color: "#e5533d" }}><strong className="tf-num">{blockedN}</strong> bloq.</span>}
                <span><strong className="tf-num">{cMtgs}</strong> reuniones</span>
                <span><strong className="tf-num">{cPages}</strong> piezas</span>
              </div>
            </div>
          );
        })}
      </div>
      {showModal && (
        <Modal title="Nuevo cliente" onClose={() => setShowModal(false)}>
          <Input label="Nombre del cliente" placeholder="Ej: BJM Logística" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} autoFocus />
          <Input label="Rubro" placeholder="Ej: Gastronomía, Arquitectura…" value={form.industry} onChange={e => setForm({ ...form, industry: e.target.value })} />
          <ServicePicker value={form.services} onChange={v => setForm({ ...form, services: v })} />
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
            <Input label="Cliente desde (año)" type="number" min="2000" max="2100" value={form.since} onChange={e => setForm({ ...form, since: e.target.value })} />
            <Select label="Estado" value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
              <option value="active">Activo</option><option value="paused">En pausa</option><option value="closed">Cerrado</option>
            </Select>
          </div>
          <div style={{ marginBottom: 20 }}>
            <FieldLabel>Color</FieldLabel>
            <div style={{ display: "flex", gap: 8 }}>{CLIENT_COLORS.map(col => <button key={col} onClick={() => setForm({ ...form, color: col })} aria-label={`Color ${col}`} style={{ width: 26, height: 26, borderRadius: "50%", background: col, cursor: "pointer", border: "none", boxShadow: form.color === col ? "0 0 0 2px var(--raised), 0 0 0 4px var(--tx)" : "none" }} />)}</div>
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setShowModal(false)}>Cancelar</Btn>
            <Btn onClick={addClient} disabled={!form.name.trim()}>Crear cliente</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
};

// ─── Pieza de contenido: formulario compartido (ficha del cliente y calendario) ─
const emptyPieceForm = (currentUser, defaults = {}) => ({ title: "", content: "", contentDoc: null, status: "production", trial: false, releaseDate: "", type: "post", authorId: currentUser.id, date: toYMD(new Date()), notes: [], ...defaults });
const pieceToForm = (p, currentUser) => ({ title: p.title, clientId: p.clientId, content: p.content, contentDoc: p.contentDoc || null, status: contentStatus(p), type: p.type || "post", authorId: p.authorId || currentUser.id, date: p.date || toYMD(new Date()), notes: p.notes || [], trial: !!p.trial, releaseDate: p.releaseDate || "" });
const pieceFromForm = (f, currentUser) => ({
  title: f.title.trim(), content: f.content, contentDoc: f.contentDoc || null, status: f.status || "production",
  trial: !!f.trial, releaseDate: f.trial ? (f.releaseDate || addDays(f.date || toYMD(new Date()), 1)) : "",
  type: f.type || "post", authorId: f.authorId || currentUser.id, date: f.date || toYMD(new Date()),
  notes: (f.notes || []).filter(n => n.text.trim()),
});
const PieceFormFields = ({ form, setForm, users, currentUser, editorKey, clients }) => (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
            <div style={{ gridColumn: "1/-1" }}><Input label="Título" placeholder="Ej: Post lanzamiento nuevo producto" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} autoFocus /></div>
            {clients && <div style={{ gridColumn: "1/-1" }}>
              <Select label="Cliente" value={form.clientId} onChange={e => setForm({ ...form, clientId: e.target.value })}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
            </div>}
            <Select label="Tipo" value={form.type || "post"} onChange={e => setForm({ ...form, type: e.target.value })}>
              <option value="post">Post</option><option value="reel">Reel</option><option value="story">Story</option><option value="campana">Campaña</option><option value="otro">Otro</option>
            </Select>
            <Select label="Responsable" value={form.authorId || currentUser.id} onChange={e => setForm({ ...form, authorId: e.target.value })}>
              {users.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
            </Select>
            <div style={{ gridColumn: "1/-1", marginBottom: 16 }}>
              <label className="tf-toggle">
                <input type="checkbox" checked={!!form.trial} onChange={e => {
                  const trial = e.target.checked;
                  setForm(f => ({ ...f, trial,
                    releaseDate: trial ? (f.releaseDate || addDays(f.date || toYMD(new Date()), 1)) : "",
                    status: !trial && f.status === "release" ? "scheduled" : f.status }));
                }} />
                <span><strong>Reel de prueba</strong><br /><span style={{ color: "var(--tx3)", fontSize: 13 }}>Se publica primero solo para no seguidores y después se libera a todos.</span></span>
              </label>
            </div>
            <Input label={form.trial ? "Publicación de prueba" : "Fecha de publicación"} type="date" value={form.date || toYMD(new Date())} onChange={e => setForm({ ...form, date: e.target.value })} />
            {form.trial
              ? <Input label="Fecha de liberación" type="date" value={form.releaseDate || addDays(form.date || toYMD(new Date()), 1)} min={form.date} onChange={e => setForm({ ...form, releaseDate: e.target.value })} />
              : <div />}
            <div style={{ gridColumn: "1/-1" }}>
              <Select label="Estado" value={form.status || "production"} onChange={e => setForm({ ...form, status: e.target.value })}>
                {flowFor(form).map(k => <option key={k} value={k}>{statusLabel(form, k)}</option>)}
              </Select>
            </div>
            <div style={{ gridColumn: "1/-1" }}>
              <RichEditor key={editorKey} label="Brief y copy" doc={form.contentDoc} text={form.content}
                onChange={({ doc, text }) => setForm(f => ({ ...f, contentDoc: doc, content: text }))}
                placeholder="Mensaje principal, copy, referencias… (# título, - lista, [] checklist)" />
            </div>
            <div style={{ gridColumn: "1/-1" }}>
              <label className="tf-label">
                Action notes {form.notes?.length > 0 && <span style={{ color: "var(--tx4)", fontWeight: 400 }}>({form.notes.filter(n=>n.checked).length}/{form.notes.length})</span>}
              </label>
              {(form.notes || []).map((n, i) => (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                  <button onClick={() => setForm(f => ({ ...f, notes: f.notes.map((nn, ii) => ii === i ? { ...nn, checked: !nn.checked } : nn) }))}
                    style={{ width: 16, height: 16, borderRadius: 4, border: `1.5px solid ${n.checked ? "#3db88a" : "var(--line-strong)"}`, background: n.checked ? "#3db88a" : "transparent", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 10, cursor: "pointer", padding: 0 }}>
                    {n.checked ? "✓" : ""}
                  </button>
                  <input value={n.text} onChange={e => setForm(f => ({ ...f, notes: f.notes.map((nn, ii) => ii === i ? { ...nn, text: e.target.value } : nn) }))}
                    style={{ flex: 1, border: "1.5px solid var(--line)", borderRadius: 6, padding: "6px 10px", fontSize: 13, fontFamily: "inherit", outline: "none", background: "var(--field)", textDecoration: n.checked ? "line-through" : "none", color: n.checked ? "var(--tx3)" : "var(--tx)" }} />
                  <button onClick={() => setForm(f => ({ ...f, notes: f.notes.filter((_, ii) => ii !== i) }))} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx5)", padding: 2 }}><Icon name="x" size={13} /></button>
                </div>
              ))}
              <button onClick={() => setForm(f => ({ ...f, notes: [...(f.notes||[]), { text: "", checked: false }] }))}
                style={{ display: "flex", alignItems: "center", gap: 4, background: "none", border: "1.5px dashed var(--line-strong)", borderRadius: 8, padding: "6px 14px", fontSize: 12, color: "var(--tx3)", cursor: "pointer", fontFamily: "inherit", marginTop: 4 }}>
                <Icon name="plus" size={12} /> Agregar nota
              </button>
            </div>
          </div>
);
// Modal independiente (se usa desde el calendario, con selector de cliente)
const PieceModal = ({ piece, defaults, clients, users, currentUser, onSave, onClose }) => {
  const [form, setForm] = useState(() => piece ? pieceToForm(piece, currentUser) : emptyPieceForm(currentUser, { clientId: clients[0]?.id || "", ...defaults }));
  const valid = form.title?.trim() && form.clientId;
  return (
    <Modal title={piece ? "Editar contenido" : "Nuevo contenido"} onClose={onClose} wide>
      <PieceFormFields form={form} setForm={setForm} users={users} currentUser={currentUser} editorKey={piece?.id || "nuevo"} clients={clients} />
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 16 }}>
        <Btn variant="secondary" onClick={onClose}>Cancelar</Btn>
        <Btn onClick={() => valid && onSave({ clientId: form.clientId, ...pieceFromForm(form, currentUser) })} disabled={!valid}>{piece ? "Guardar" : "Crear contenido"}</Btn>
      </div>
    </Modal>
  );
};

// ─── Client Detail ────────────────────────────────────────────────────────────
const ClientDetail = ({ initialTab, client, clients, setClients, tasks, setTasks, pages, setPages, meetings, setMeetings, tags, setTags, users, currentUser, onBack, addActivity }) => {
  const TAB_SLUGS = { contenido: "pages", reuniones: "meetings", tareas: "tasks" };
  const [tab, setTab]                 = useState(TAB_SLUGS[initialTab] || "tasks");
  useEffect(() => { if (initialTab && TAB_SLUGS[initialTab]) setTab(TAB_SLUGS[initialTab]); }, [initialTab]);
  const [editingTask, setEditingTask] = useState(null);
  const [showNewTask, setShowNewTask] = useState(false);
  const [editingPage, setEditingPage] = useState(null);
  const [showPageModal, setShowPageModal]   = useState(false);
  const [showMeetingModal, setShowMeetingModal] = useState(false);
  const [editingMeeting, setEditingMeeting]     = useState(null);
  const [showEditClient, setShowEditClient]     = useState(false);
  const emptyPageForm = () => ({ title: "", content: "", contentDoc: null, status: "production", trial: false, releaseDate: "", type: "post", authorId: currentUser.id, date: toYMD(new Date()), notes: [] });
  const [pageForm, setPageForm]       = useState(emptyPageForm());
  const [tagFilter, setTagFilter]     = useState("all");
  const [clientForm, setClientForm]   = useState(null);
  const [previewPage, setPreviewPage] = useState(null);

  // Render text with clickable links
  const renderWithLinks = (text, style = {}) => {
    if (!text) return null;
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const parts = text.split(urlRegex);
    return <span style={style}>{parts.map((part, i) => /^https?:\/\//.test(part)
      ? <a key={i} href={part} target="_blank" rel="noreferrer" style={{ color: "#3b6ef5", textDecoration: "underline", wordBreak: "break-all" }}>{part}</a>
      : part)}</span>;
  };

  const liveClient = clients.find(c => c.id === client.id) || client;
  const cTasks    = tasks.filter(t => t.clientId === client.id);
  const cPages    = pages.filter(p => p.clientId === client.id);
  const cMeetings = [...meetings.filter(m => m.clientId === client.id)].sort((a, b) => b.date.localeCompare(a.date));
  const cTags     = tags.filter(t => t.clientId === client.id);
  const filtered  = tagFilter === "all" ? cTasks : cTasks.filter(t => (t.tagIds || []).includes(tagFilter));
  const cs        = clientStatusMap[liveClient.status || "active"];

  const updateLogo = (logo) => setClients(p => p.map(c => c.id === client.id ? { ...c, logo } : c));
  const saveTask = (form) => {
    if (editingTask) { setTasks(p => p.map(t => t.id === editingTask.id ? { ...t, ...form } : t)); addActivity(createEvent("task_status", `editó la tarea "${form.title}"`, currentUser.id, { clientId: client.id })); }
    else { setTasks(p => [...p, { id: "t" + Date.now(), clientId: client.id, ...form, createdAt: Date.now() }]); addActivity(createEvent("task_created", `creó la tarea "${form.title}" en ${liveClient.name}`, currentUser.id, { clientId: client.id })); }
    setEditingTask(null); setShowNewTask(false);
  };
  const saveMeeting = (form) => {
    if (editingMeeting) setMeetings(p => p.map(m => m.id === editingMeeting.id ? { ...m, ...form } : m));
    else { setMeetings(p => [...p, { id: "m" + Date.now(), clientId: client.id, ...form, createdAt: Date.now() }]); addActivity(createEvent("meeting_created", `registró la reunión "${form.title}" con ${liveClient.name}`, currentUser.id, { clientId: client.id })); }
    setEditingMeeting(null); setShowMeetingModal(false);
  };
  const convertAction = (meetingId, itemIdx, taskData) => {
    setMeetings(p => p.map(m => m.id === meetingId ? { ...m, actionItems: m.actionItems.map((ai, i) => i === itemIdx ? { ...ai, converted: true } : ai) } : m));
    const newTask = { id: "t" + Date.now(), ...taskData, tagIds: [], hours: "", notes: "", blockedReason: "", subtasks: [], status: "todo", createdAt: Date.now() };
    setTasks(p => [...p, newTask]);
    addActivity(createEvent("action_converted", `convirtió un action item en tarea: "${taskData.title}"`, currentUser.id, { clientId: taskData.clientId }));
  };
  const toggleAction = (meetingId, itemIdx) => {
    setMeetings(p => p.map(m => m.id === meetingId ? {
      ...m, actionItems: m.actionItems.map((ai, i) => {
        if (i !== itemIdx) return ai;
        const item = typeof ai === "string" ? { text: ai, converted: false, checked: false } : { checked: false, ...ai };
        return { ...item, checked: !item.checked };
      })
    } : m));
  };
  const savePage = () => {
    if (!pageForm.title.trim()) return;
    const data = { title: pageForm.title, content: pageForm.content, contentDoc: pageForm.contentDoc || null, status: pageForm.status || "production", trial: !!pageForm.trial, releaseDate: pageForm.trial ? (pageForm.releaseDate || addDays(pageForm.date || toYMD(new Date()), 1)) : "", type: pageForm.type || "post", authorId: pageForm.authorId || currentUser.id, date: pageForm.date || toYMD(new Date()), notes: (pageForm.notes || []).filter(n => n.text.trim()) };
    if (editingPage) {
      setPages(pages.map(p => p.id === editingPage.id ? { ...p, ...data } : p));
      if (contentStatus(editingPage) !== data.status) addActivity(createEvent("task_status", `movió "${data.title}" a ${statusLabel(data, data.status)}`, currentUser.id, { clientId: client.id }));
    } else {
      setPages([...pages, { id: "p" + Date.now(), clientId: client.id, ...data, createdAt: Date.now() }]);
      addActivity(createEvent("task_created", `sumó la pieza "${data.title}" en ${liveClient.name}`, currentUser.id, { clientId: client.id }));
    }
    setPageForm(emptyPageForm()); setEditingPage(null); setShowPageModal(false);
  };

  const setPieceStatus = (p, st) => {
    setPages(prev => prev.map(x => x.id === p.id ? { ...x, status: st } : x));
    addActivity(createEvent("task_status", `movió "${p.title}" a ${statusLabel(p, st)}`, currentUser.id, { clientId: client.id }));
  };
  const pendingPieces   = cPages.filter(p => !isPublished(p)).sort((a, b) => (a.date || "9").localeCompare(b.date || "9"));
  const publishedPieces = cPages.filter(isPublished).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const [showPublished, setShowPublished] = useState(false);

  const tabList = [{ id: "tasks", label: "Tareas", count: cTasks.filter(t => t.status !== "done").length }, { id: "pages", label: "Contenido", count: cPages.filter(p => !isPublished(p)).length }, { id: "meetings", label: "Reuniones", count: cMeetings.length }];
  const [taskView, setTaskView] = usePersisted("tf-client-tasks-view", "board");
  const act = useTaskActions({ tasks, setTasks, addActivity, currentUser, clientName: liveClient.name });
  const openEditClient = () => { setClientForm({ name: liveClient.name, industry: liveClient.industry || "", status: liveClient.status || "active", since: liveClient.since || new Date().getFullYear(), services: liveClient.services || [], color: liveClient.color || CLIENT_COLORS[0] }); setShowEditClient(true); };

  return (
    <div>
      <button onClick={onBack} className="tf-back"><Icon name="chevL" size={14} /> Clientes</button>
      <div className="tf-client-head">
        <LogoUploader client={liveClient} onUpload={updateLogo} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="tf-eyebrow" style={{ fontSize: 22, lineHeight: 1.15 }}>{liveClient.industry || "Cliente"}{liveClient.since ? ` · desde ${liveClient.since}` : ""}</div>
          <h2 style={{ margin: "2px 0 12px", fontSize: 38, lineHeight: 1.05, fontWeight: 700 }}>{liveClient.name}</h2>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span className="tf-pill" style={{ color: cs.color, background: cs.color + "1a" }}>{cs.label}</span>
            <ServicePills services={liveClient.services} />
            <Btn variant="accent" onClick={openEditClient} style={{ padding: "6px 12px", fontSize: 13 }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="edit" size={13} /> Editar</span></Btn>
          </div>
        </div>
      </div>

      <div className="tf-toolbar">
        <div className="tf-seg" role="tablist" aria-label="Secciones del cliente">
          {tabList.map(t => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>{t.label} <span style={{ opacity: .5 }}>{t.count}</span></button>)}
        </div>
        {tab === "tasks" && <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <ViewToggle value={taskView} onChange={setTaskView} />
          <Btn onClick={() => { setEditingTask(null); setShowNewTask(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nueva tarea</span></Btn>
        </div>}
        {tab === "pages" && <Btn onClick={() => { setEditingPage(null); setPageForm(emptyPageForm()); setShowPageModal(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nueva pieza</span></Btn>}
        {tab === "meetings" && <Btn onClick={() => { setEditingMeeting(null); setShowMeetingModal(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nueva reunión</span></Btn>}
      </div>

      {tab === "tasks" && (
        <div>
          {cTags.length > 0 && <div style={{ marginBottom: 12 }}>
            <Chips value={tagFilter} onChange={setTagFilter} options={[{ value: "all", label: "Todas" }, ...cTags.map(t => ({ value: t.id, label: t.label, color: t.color }))]} />
          </div>}
          {taskView === "board"
            ? <TaskBoard tasks={filtered} clients={[liveClient]} users={users} tags={tags} showClient={false} onEdit={t => { setEditingTask(t); setShowNewTask(true); }} onStatusChange={act.setStatus} />
            : <div className="tf-card" style={{ overflow: "hidden" }}>
                {filtered.length === 0 && <div style={{ padding: "28px 20px" }}><Empty>Todavía no hay tareas para este cliente.</Empty></div>}
                {[...filtered].sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || (a.dueDate || "9").localeCompare(b.dueDate || "9")).map(t =>
                  <TaskRow key={t.id} task={t} clients={[liveClient]} users={users} tags={tags} showClient={false}
                    onEdit={t => { setEditingTask(t); setShowNewTask(true); }} onDelete={act.remove} onStatusChange={act.setStatus} />)}
              </div>}
        </div>
      )}

      {tab === "meetings" && (
        <div>
          {cMeetings.length === 0 && <div className="tf-card" style={{ padding: 28 }}><Empty>Sin reuniones registradas.</Empty></div>}
          <div className="tf-meeting-grid" style={{ gap: 14 }}>
            {cMeetings.map(m => <MeetingCard key={m.id} meeting={m} clients={[liveClient]} users={users}
              onEdit={m => { setEditingMeeting(m); setShowMeetingModal(true); }}
              onDelete={id => setMeetings(meetings.filter(m => m.id !== id))}
              onConvertAction={convertAction}
              onToggleAction={toggleAction} />)}
          </div>
        </div>
      )}

      {tab === "pages" && (
        <div>
          
          {cPages.length === 0 && <div className="tf-card" style={{ padding: 28 }}><Empty>Todavía no hay piezas de contenido. Sumá posts, reels o stories para verlas en el calendario.</Empty></div>}
          {[["Pendiente", pendingPieces, true], ["Publicado", publishedPieces, showPublished]].map(([groupTitle, list, visible]) => list.length > 0 && (
            <div key={groupTitle} style={{ marginBottom: 24 }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 12 }}>
                <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{groupTitle} <span style={{ color: "var(--tx4)", fontWeight: 500 }}>{list.length}</span></h3>
                {groupTitle === "Publicado" && <button className="tf-back" style={{ margin: 0 }} onClick={() => setShowPublished(v => !v)}>{showPublished ? "Ocultar" : "Mostrar"}</button>}
              </div>
              {visible && <div className="tf-piece-grid">
                {list.map(p => {
                  const author = users.find(u => u.id === p.authorId);
                  const tp     = CONTENT_TYPES[p.type] || CONTENT_TYPES.otro;
                  const notes  = p.notes || [];
                  const checked = notes.filter(n => n.checked).length;
                  const published = isPublished(p);
                  const nextAct = pieceAction(p);
                  const dl = nextAct?.date ? dueLabel(nextAct.date) : null;
                  const openEdit = () => { setEditingPage(p); setPageForm({ title: p.title, content: p.content, contentDoc: p.contentDoc || null, status: contentStatus(p), type: p.type || "post", authorId: p.authorId || currentUser.id, date: p.date || toYMD(new Date()), notes: p.notes || [], trial: !!p.trial, releaseDate: p.releaseDate || "" }); setShowPageModal(true); };
                  return (
                    <div key={p.id} className="tf-piece" style={{ opacity: published ? .7 : 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, color: tp.color }}>{tp.label}</span>
                        {p.trial && <span className="tf-service">De prueba</span>}
                        <span style={{ marginLeft: "auto" }}><ContentStatusSelect piece={p} value={contentStatus(p)} onChange={st => setPieceStatus(p, st)} /></span>
                      </div>
                      <div onClick={() => setPreviewPage(p)} style={{ cursor: "pointer", flex: 1 }}>
                        <div style={{ fontSize: 17, fontWeight: 600, lineHeight: 1.3, letterSpacing: "-0.01em" }}>{p.title}</div>
                        {p.content && <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--tx3)", lineHeight: 1.5, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{p.content}</p>}
                      </div>
                      {notes.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--tx3)", marginBottom: 6 }}>
                            <span>Notas {checked}/{notes.length}</span>
                            <div style={{ flex: 1, height: 3, background: "var(--surface-2)", borderRadius: 3, overflow: "hidden" }}><div style={{ width: `${(checked / notes.length) * 100}%`, height: "100%", background: "#16a34a" }} /></div>
                          </div>
                          {notes.map((n, i) => (
                            <label key={i} style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 4, cursor: "pointer" }}>
                              <input type="checkbox" checked={!!n.checked} onChange={() => setPages(pages.map(pg => pg.id !== p.id ? pg : { ...pg, notes: pg.notes.map((nn, ii) => ii === i ? { ...nn, checked: !nn.checked } : nn) }))} style={{ marginTop: 2, accentColor: "#16a34a" }} />
                              <span style={{ fontSize: 13, color: n.checked ? "var(--tx4)" : "var(--tx2)", textDecoration: n.checked ? "line-through" : "none" }}>{n.text}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line-soft)" }}>
                        {author && <Avatar user={author} size={22} />}
                        {dl && !published ? <><span className="tf-verb" style={{ marginRight: 0 }}>{nextAct.verb}</span><span className="tf-pill" style={{ color: dl.color, background: dl.bg }}>{dl.text}</span></> : p.date && <span style={{ fontSize: 12, color: "var(--tx4)" }}>{statusLabel(p)} · {fmtDay(p.trial ? (p.releaseDate || p.date) : p.date)}</span>}
                        <span style={{ marginLeft: "auto", display: "flex", gap: 2 }}>
                          <button onClick={openEdit} className="tf-icon-btn" aria-label="Editar pieza"><Icon name="edit" size={14} /></button>
                          <button onClick={() => { if (window.confirm(`¿Borrar "${p.title}"?`)) setPages(pages.filter(pg => pg.id !== p.id)); }} className="tf-icon-btn" aria-label="Borrar pieza"><Icon name="trash" size={14} /></button>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>}
            </div>
          ))}
        </div>
      )}

      {showEditClient && clientForm && (
        <Modal title="Editar cliente" onClose={() => setShowEditClient(false)}>
          <Input label="Nombre" value={clientForm.name} onChange={e => setClientForm({ ...clientForm, name: e.target.value })} />
          <Input label="Rubro" value={clientForm.industry} onChange={e => setClientForm({ ...clientForm, industry: e.target.value })} />
          <ServicePicker value={clientForm.services} onChange={v => setClientForm({ ...clientForm, services: v })} />
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
            <Select label="Estado" value={clientForm.status} onChange={e => setClientForm({ ...clientForm, status: e.target.value })}>
              <option value="active">Activo</option><option value="paused">En pausa</option><option value="closed">Cerrado</option>
            </Select>
            <Input label="Cliente desde (año)" type="number" min="2000" max="2100" value={clientForm.since} onChange={e => setClientForm({ ...clientForm, since: parseInt(e.target.value) || "" })} />
          </div>
          <div style={{ marginBottom: 20 }}>
            <FieldLabel>Color</FieldLabel>
            <div style={{ display: "flex", gap: 8 }}>{CLIENT_COLORS.map(col => <button key={col} onClick={() => setClientForm({ ...clientForm, color: col })} aria-label={`Color ${col}`} style={{ width: 26, height: 26, borderRadius: "50%", background: col, cursor: "pointer", border: "none", boxShadow: clientForm.color === col ? "0 0 0 2px var(--raised), 0 0 0 4px var(--tx)" : "none" }} />)}</div>
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setShowEditClient(false)}>Cancelar</Btn>
            <Btn disabled={!clientForm.name.trim()} onClick={() => {
              const name = clientForm.name.trim();
              const initials = name.split(/\s+/).slice(0, 2).map(w => w[0].toUpperCase()).join("");
              setClients(p => p.map(c => c.id === client.id ? { ...c, ...clientForm, name, initials } : c));
              if ((liveClient.status || "active") !== clientForm.status) addActivity(createEvent("client_status", `cambió ${name} a ${clientStatusMap[clientForm.status]?.label}`, currentUser.id, { clientId: client.id }));
              setShowEditClient(false);
            }}>Guardar</Btn>
          </div>
        </Modal>
      )}
      {(showNewTask || editingTask) && <TaskModal task={editingTask} clients={[liveClient]} users={users} tags={tags} setTags={setTags} currentUser={currentUser} onSave={saveTask} onClose={() => { setEditingTask(null); setShowNewTask(false); }} />}
      {(showMeetingModal || editingMeeting) && <MeetingModal meeting={editingMeeting} clients={[liveClient]} users={users} currentUser={currentUser} onSave={saveMeeting} onClose={() => { setEditingMeeting(null); setShowMeetingModal(false); }} />}
      {previewPage && (() => {
        const p      = previewPage;
        const author = users.find(u => u.id === p.authorId);
        const typeMap = { post: { label: "Post", color: "#3b6ef5" }, reel: { label: "Reel", color: "#e86c4a" }, story: { label: "Story", color: "#f0a030" }, campana: { label: "Campaña", color: "#a855f7" }, otro: { label: "Otro", color: "#64748b" } };
        const tp     = typeMap[p.type] || typeMap.otro;
        const notes  = p.notes || [];
        return (
          <Modal title="" onClose={() => setPreviewPage(null)} wide>
            {/* Header */}
            <div style={{ marginBottom: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: tp.color, background: tp.color + "15", padding: "3px 10px", borderRadius: 20 }}>{tp.label}</span>
                {p.date && <span style={{ fontSize: 12, color: "var(--tx4)" }}>{fmtDay(p.date)}</span>}
                {author && <span style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--tx3)" }}><Avatar user={author} size={18} />{author.name}</span>}
              </div>
              <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, lineHeight: 1.3 }}>{p.title}</h2>
              <div style={{ height: 3, background: tp.color, borderRadius: 2, marginTop: 12 }} />
            </div>

            {/* Content */}
            {p.content && (
              <div style={{ marginBottom: 20, padding: "8px 20px", background: "var(--surface-2)", borderRadius: 12 }}>
                <RichView doc={p.contentDoc} text={p.content} />
              </div>
            )}

            {/* Action notes */}
            {notes.length > 0 && (
              <div style={{ marginBottom: 20 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "var(--tx3)", marginBottom: 10 }}>
                  Action notes — {notes.filter(n=>n.checked).length}/{notes.length} completadas
                </div>
                {notes.map((n, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 12px", marginBottom: 4, background: n.checked ? "var(--ok-bg)" : "var(--field)", borderRadius: 8, border: "1px solid", borderColor: n.checked ? "#3db88a25" : "var(--line)" }}>
                    <div style={{ width: 16, height: 16, borderRadius: 4, border: `1.5px solid ${n.checked ? "#3db88a" : "var(--line-strong)"}`, background: n.checked ? "#3db88a" : "transparent", flexShrink: 0, marginTop: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 10 }}>{n.checked ? "✓" : ""}</div>
                    <span style={{ fontSize: 13, color: n.checked ? "var(--tx3)" : "var(--tx2)", textDecoration: n.checked ? "line-through" : "none", flex: 1, lineHeight: 1.5 }}>{renderWithLinks(n.text)}</span>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Btn variant="secondary" onClick={() => setPreviewPage(null)}>Cerrar</Btn>
              <Btn variant="accent" onClick={() => { setPreviewPage(null); setEditingPage(p); setPageForm({ title: p.title, content: p.content, contentDoc: p.contentDoc || null, status: contentStatus(p), type: p.type || "post", authorId: p.authorId || currentUser.id, date: p.date || toYMD(new Date()), notes: p.notes || [], trial: !!p.trial, releaseDate: p.releaseDate || "" }); setShowPageModal(true); }}>
                <span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="edit" size={13} /> Editar</span>
              </Btn>
            </div>
          </Modal>
        );
      })()}

      {showPageModal && (
        <Modal title={editingPage ? "Editar contenido" : "Nuevo contenido"} onClose={() => { setShowPageModal(false); setEditingPage(null); }} wide>
          <PieceFormFields form={pageForm} setForm={setPageForm} users={users} currentUser={currentUser} editorKey={editingPage?.id || "nuevo"} />
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 16 }}>
            <Btn variant="secondary" onClick={() => { setShowPageModal(false); setEditingPage(null); }}>Cancelar</Btn>
            <Btn onClick={savePage} disabled={!pageForm.title?.trim()}>{editingPage ? "Guardar" : "Crear contenido"}</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
};

// ─── Tasks View ───────────────────────────────────────────────────────────────
const usePersisted = (key, initial) => {
  const [v, setV] = useState(() => { try { return localStorage.getItem(key) || initial; } catch { return initial; } });
  useEffect(() => { try { localStorage.setItem(key, v); } catch {} }, [key, v]);
  return [v, setV];
};
const SearchBox = ({ value, onChange, placeholder }) => (
  <div className="tf-search"><Icon name="search" size={15} /><input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} /></div>
);

// Acciones comunes sobre tareas (lista, tablero, ficha de cliente)
const useTaskActions = ({ tasks, setTasks, addActivity, currentUser, clientName }) => ({
  save: (editing, form, fixedClientId) => {
    if (editing) { setTasks(p => p.map(t => t.id === editing.id ? { ...t, ...form } : t)); addActivity(createEvent("task_status", `editó la tarea "${form.title}"`, currentUser.id, { clientId: form.clientId || fixedClientId })); }
    else { const clientId = fixedClientId || form.clientId; setTasks(p => [...p, { id: "t" + Date.now(), ...form, clientId, createdAt: Date.now() }]); addActivity(createEvent("task_created", `creó la tarea "${form.title}"${clientName ? ` en ${clientName}` : ""}`, currentUser.id, { clientId })); }
  },
  remove: (id) => { const t = tasks.find(x => x.id === id); setTasks(p => p.filter(x => x.id !== id)); addActivity(createEvent("task_status", `eliminó la tarea "${t?.title || ""}"`, currentUser.id, { clientId: t?.clientId })); },
  setStatus: (id, st) => { const t = tasks.find(x => x.id === id); setTasks(p => p.map(x => x.id === id ? { ...x, status: st } : x)); addActivity(createEvent(st === "blocked" ? "task_blocked" : "task_status", `movió "${t?.title}" a ${statusMap[st]?.label}`, currentUser.id, { clientId: t?.clientId })); },
});

const TasksView = ({ tasks, setTasks, clients, users, tags, setTags, currentUser, addActivity }) => {
  const [view, setView]                 = usePersisted("tf-tasks-view", "list");
  const [who, setWho]                   = useState("all");
  const [statusFilter, setStatusFilter] = useState("open");
  const [clientFilter, setClientFilter] = useState("all");
  const [q, setQ]                       = useState("");
  const [editingTask, setEditingTask]   = useState(null);
  const [showNewTask, setShowNewTask]   = useState(false);
  const act = useTaskActions({ tasks, setTasks, addActivity, currentUser });

  const byDate = (a, b) => (a.dueDate || "9").localeCompare(b.dueDate || "9") || (a.createdAt || 0) - (b.createdAt || 0);
  const base = tasks.filter(t =>
    (who === "all" || getAssigneeIds(t).includes(currentUser.id)) &&
    (clientFilter === "all" || t.clientId === clientFilter) &&
    (!q.trim() || t.title.toLowerCase().includes(q.trim().toLowerCase())));
  const listed = base.filter(t => statusFilter === "open" ? t.status !== "done" : statusFilter === "all" ? true : t.status === statusFilter).sort(byDate);
  const count = (st) => base.filter(t => st === "open" ? t.status !== "done" : t.status === st).length;

  const openEdit = (t) => { setEditingTask(t); setShowNewTask(true); };
  return (
    <div>
      <PageHeader eyebrow="Tareas" title={who === "mine" ? "Lo mío" : "Todo el estudio"} muted={`${count("open")} abiertas`}
        action={<Btn onClick={() => { setEditingTask(null); setShowNewTask(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nueva tarea</span></Btn>} />

      <div className="tf-toolbar">
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <ViewToggle value={view} onChange={setView} />
          <div className="tf-seg">
            {[["all", "Todo el equipo"], ["mine", "Mis tareas"]].map(([v, l]) => <button key={v} className={who === v ? "on" : ""} onClick={() => setWho(v)}>{l}</button>)}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <SearchBox value={q} onChange={setQ} placeholder="Buscar tarea" />
          <select className="tf-select-sm" value={clientFilter} onChange={e => setClientFilter(e.target.value)} aria-label="Filtrar por cliente">
            <option value="all">Todos los clientes</option>
            {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </div>

      {view === "list" ? <>
        <div style={{ marginBottom: 12 }}>
          <Chips value={statusFilter} onChange={v => setStatusFilter(v === "all" && statusFilter !== "all" ? "open" : v)} options={[
            { value: "open", label: "Abiertas", count: count("open") },
            { value: "todo", label: "Por hacer", count: count("todo") },
            { value: "doing", label: "En progreso", count: count("doing") },
            { value: "blocked", label: "Bloqueadas", count: count("blocked") },
            { value: "done", label: "Completadas", count: count("done") },
          ]} />
        </div>
        <div className="tf-card" style={{ overflow: "hidden" }}>
          {listed.length === 0 && <div style={{ padding: "28px 20px" }}><Empty>No hay tareas con estos filtros.</Empty></div>}
          {listed.map(t => <TaskRow key={t.id} task={t} clients={clients} users={users} tags={tags} onEdit={openEdit} onDelete={act.remove} onStatusChange={act.setStatus} />)}
        </div>
      </> : (
        <TaskBoard tasks={base.filter(t => t.status !== "done" || (t.doneAt || 0) > Date.now() - 14 * 864e5 || !t.doneAt)} clients={clients} users={users} tags={tags} onEdit={openEdit} onStatusChange={act.setStatus} />
      )}

      {(showNewTask || editingTask) && <TaskModal task={editingTask} clients={clients} users={users} tags={tags} setTags={setTags} currentUser={currentUser}
        onSave={form => { act.save(editingTask, form); setEditingTask(null); setShowNewTask(false); }}
        onClose={() => { setEditingTask(null); setShowNewTask(false); }} />}
    </div>
  );
};

// ─── Meetings View ────────────────────────────────────────────────────────────
const MeetingsView = ({ meetings, setMeetings, clients, users, tasks, setTasks, currentUser, addActivity }) => {
  const [showModal, setShowModal]           = useState(false);
  const [editingMeeting, setEditingMeeting] = useState(null);
  const [clientFilter, setClientFilter]     = useState("all");
  const filtered = (clientFilter === "all" ? meetings : meetings.filter(m => m.clientId === clientFilter));
  const sorted   = [...filtered].sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0));
  const saveMeeting = (form) => {
    if (editingMeeting) setMeetings(p => p.map(m => m.id === editingMeeting.id ? { ...m, ...form } : m));
    else { setMeetings(p => [...p, { id: "m" + Date.now(), ...form, createdAt: Date.now() }]); addActivity(createEvent("meeting_created", `registró la reunión "${form.title}"`, currentUser.id, { clientId: form.clientId })); }
    setEditingMeeting(null); setShowModal(false);
  };
  const convertAction = (meetingId, itemIdx, taskData) => {
    setMeetings(p => p.map(m => m.id === meetingId ? { ...m, actionItems: m.actionItems.map((ai, i) => i === itemIdx ? { ...ai, converted: true } : ai) } : m));
    setTasks(p => [...p, { id: "t" + Date.now(), ...taskData, tagIds: [], hours: "", notes: "", blockedReason: "", subtasks: [], status: "todo", createdAt: Date.now() }]);
    addActivity(createEvent("action_converted", `convirtió un action item en tarea: "${taskData.title}"`, currentUser.id, { clientId: taskData.clientId }));
  };
  const toggleAction = (meetingId, itemIdx) => {
    setMeetings(p => p.map(m => m.id === meetingId ? {
      ...m, actionItems: m.actionItems.map((ai, i) => {
        if (i !== itemIdx) return ai;
        const item = typeof ai === "string" ? { text: ai, converted: false, checked: false } : { checked: false, ...ai };
        return { ...item, checked: !item.checked };
      })
    } : m));
  };
  return (
    <div>
      <PageHeader eyebrow="Reuniones" title="Notas y próximos pasos" muted={`${meetings.length}`}
        action={<Btn onClick={() => { setEditingMeeting(null); setShowModal(true); }}><span style={{ display: "flex", alignItems: "center", gap: 6 }}><Icon name="plus" size={14} /> Nueva reunión</span></Btn>} />
      <div className="tf-toolbar">
        <select className="tf-select-sm" value={clientFilter} onChange={e => setClientFilter(e.target.value)} aria-label="Filtrar por cliente">
          <option value="all">Todos los clientes</option>
          {[...clients].sort((a, b) => a.name.localeCompare(b.name, "es")).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      {sorted.length === 0 && <div className="tf-card" style={{ padding: 28 }}><Empty>Sin reuniones registradas.</Empty></div>}
      <div className="tf-meeting-grid">
        {sorted.map(m => <MeetingCard key={m.id} meeting={m} clients={clients} users={users}
          onEdit={m => { setEditingMeeting(m); setShowModal(true); }}
          onDelete={id => setMeetings(p => p.filter(m => m.id !== id))}
          onConvertAction={convertAction}
          onToggleAction={toggleAction} />)}
      </div>
      {(showModal || editingMeeting) && <MeetingModal meeting={editingMeeting} clients={clients} users={users} currentUser={currentUser} onSave={saveMeeting} onClose={() => { setEditingMeeting(null); setShowModal(false); }} />}
    </div>
  );
};

// ─── Workload View ────────────────────────────────────────────────────────────
const WorkloadView = ({ tasks, users, clients }) => {
  const [weekOffset, setWeekOffset]       = useState(0);
  const [showCompleted, setShowCompleted] = useState(false);
  const { monday, sunday } = getWeekBounds(weekOffset);
  const mStr = toYMD(monday); const sStr = toYMD(sunday);
  const fmt = (d) => d.toLocaleDateString("es-AR", { day: "numeric", month: "short" });
  const dayLabels = Array.from({ length: 7 }, (_, i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return { label: d.toLocaleDateString("es-AR", { weekday: "short", day: "numeric" }), date: toYMD(d) }; });

  // Distribute hours across all days in [startDate, dueDate] range that fall within the week
  const parseLocal = (str) => { const [y,m,d] = str.split("-").map(Number); return new Date(y, m-1, d); };

  const getHoursForDay = (task, dayDate) => {
    if (!task.hours) return 0;
    const start = task.startDate || task.dueDate;
    const end   = task.dueDate;
    if (!start || !end || dayDate < start || dayDate > end) return 0;
    // Check that this specific day is a weekday
    const d = parseLocal(dayDate);
    if (d.getDay() === 0 || d.getDay() === 6) return 0;
    // Count only weekdays in range
    const startD = parseLocal(start); const endD = parseLocal(end);
    let weekdays = 0;
    for (let cur = new Date(startD); cur <= endD; cur.setDate(cur.getDate() + 1)) {
      if (cur.getDay() !== 0 && cur.getDay() !== 6) weekdays++;
    }
    return parseFloat((parseFloat(task.hours) / Math.max(1, weekdays)).toFixed(1));
  };

  // Tasks that overlap this week (by date range or dueDate)
  const isInWeek = (t) => {
    const start = t.startDate || t.dueDate;
    const end   = t.dueDate;
    return start <= sStr && end >= mStr;
  };

  const activeTasks    = tasks.filter(t => isInWeek(t) && t.status !== "done");
  const completedTasks = tasks.filter(t => isInWeek(t) && t.status === "done");
  const weekTasks      = showCompleted ? [...activeTasks, ...completedTasks] : activeTasks;

  const lc = (h, done) => done ? "#bbb" : h === 0 ? "#f0f0f0" : h <= 24 ? "#3db88a" : h <= 35 ? "#f0a030" : "#e86c4a";

  const getUserIds = (t) => t.assigneeIds || (t.assigneeId ? [t.assigneeId] : []);

  const userStats = users.map(u => {
    const uActive    = activeTasks.filter(t => getUserIds(t).includes(u.id));
    const uCompleted = completedTasks.filter(t => getUserIds(t).includes(u.id));
    const uAll       = weekTasks.filter(t => getUserIds(t).includes(u.id));
    const tot        = uActive.reduce((s, t) => s + (parseFloat(t.hours) || 0) / Math.max(1, getUserIds(t).length), 0);
    const totAll     = uAll.reduce((s, t) => s + (parseFloat(t.hours) || 0) / Math.max(1, getUserIds(t).length), 0);
    const byDay      = dayLabels.map(dl => {
      const dayActive    = uActive.filter(t => getHoursForDay(t, dl.date) > 0);
      const dayCompleted = showCompleted ? uCompleted.filter(t => getHoursForDay(t, dl.date) > 0) : [];
      const activeH      = dayActive.reduce((s, t) => s + getHoursForDay(t, dl.date) / Math.max(1, getUserIds(t).length), 0);
      const completedH   = dayCompleted.reduce((s, t) => s + getHoursForDay(t, dl.date) / Math.max(1, getUserIds(t).length), 0);
      return { ...dl, activeH: parseFloat(activeH.toFixed(1)), completedH: parseFloat(completedH.toFixed(1)), hours: parseFloat((activeH + completedH).toFixed(1)), tasks: [...dayActive, ...dayCompleted] };
    });
    return { user: u, tasks: uActive, completedTasks: uCompleted, totalHours: parseFloat(tot.toFixed(1)), totalAllHours: parseFloat(totAll.toFixed(1)), byDay };
  });

  return (
    <div>
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", marginBottom: 28, flexWrap: "wrap", gap: 12 }}>
        <div><div className="tf-eyebrow" style={{ fontSize: 26, lineHeight: 1.1, marginBottom: 2 }}>Carga</div><h2 style={{ margin: 0, fontSize: 34, lineHeight: 1.1, fontWeight: 700 }}>Horas del equipo</h2><p style={{ margin: "8px 0 0", color: "var(--tx3)", fontSize: 14 }}>Las horas de cada tarea se reparten entre su inicio y su entrega, y entre sus responsables.</p></div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button onClick={() => setShowCompleted(s => !s)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 14px", borderRadius: 8, border: "1.5px solid", borderColor: showCompleted ? "#3db88a" : "var(--line)", background: showCompleted ? "#3db88a15" : "var(--surface)", color: showCompleted ? "#3db88a" : "var(--tx3)", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", transition: "all 0.15s" }}>
            ✓ {showCompleted ? "Ocultando completadas" : "Mostrar completadas"}
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={() => setWeekOffset(w => w - 1)} className="tf-icon-btn" aria-label="Semana anterior"><Icon name="chevL" size={16} /></button>
            <span style={{ fontSize: 13, fontWeight: 600, minWidth: 140, textAlign: "center" }}>{fmt(monday)} – {fmt(sunday)}</span>
            <button onClick={() => setWeekOffset(w => w + 1)} className="tf-icon-btn" aria-label="Semana siguiente"><Icon name="chevR" size={16} /></button>
            {weekOffset !== 0 && <button onClick={() => setWeekOffset(0)} style={{ background: "none", border: "none", fontSize: 12, color: "#3b6ef5", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>Hoy</button>}
          </div>
        </div>
      </div>

      <div className="tf-workload-cards">
        {userStats.map(({ user, tasks: uT, completedTasks: uC, totalHours, totalAllHours }) => {
          const col = lc(totalHours, false); const pct = Math.min((totalHours / 40) * 100, 100);
          return (
            <div key={user.id} style={{ background: "var(--surface)", borderRadius: 16, padding: "18px 20px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}><Avatar user={user} size={32} /><div><div style={{ fontSize: 13, fontWeight: 700 }}>{user.name}</div><div style={{ fontSize: 11, color: "var(--tx3)" }}>{uT.length} activas{showCompleted && uC.length > 0 ? ` · ${uC.length} completadas` : ""}</div></div></div>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, fontSize: 12 }}>
                <span style={{ color: "var(--tx3)" }}>Carga activa</span>
                <span style={{ fontWeight: 700, color: col }}>{totalHours}h{showCompleted && uC.length > 0 ? <span style={{ color: "var(--tx4)", fontWeight: 400 }}> +{(totalAllHours - totalHours).toFixed(1)}h ✓</span> : ""}</span>
              </div>
              <div style={{ height: 6, background: "var(--surface-2)", borderRadius: 4, overflow: "hidden", marginBottom: 8 }}><div style={{ height: "100%", width: `${pct}%`, background: col, borderRadius: 4, transition: "width 0.5s" }} /></div>
              <div style={{ fontSize: 11, color: "var(--tx3)" }}>~{(totalHours / 5).toFixed(1)}h/día estimado</div>
            </div>
          );
        })}
      </div>

      <div style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden" }}>
        <div style={{ padding: "18px 22px 14px", borderBottom: "1px solid var(--line)" }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Distribución diaria</h3>
          <p style={{ margin: "3px 0 0", fontSize: 12, color: "var(--tx3)" }}>Las horas se distribuyen entre la fecha de inicio y el deadline de cada tarea</p>
        </div>
        <div className="tf-workload-heatmap" style={{ padding: "10px 22px 0", borderBottom: "1px solid var(--line-soft)" }}>
          <div />
          {dayLabels.map(dl => <div key={dl.date} style={{ textAlign: "center", fontSize: 11, fontWeight: 600, color: dl.date === toYMD(new Date()) ? "#3b6ef5" : "var(--tx3)", paddingBottom: 8, borderBottom: dl.date === toYMD(new Date()) ? "2px solid #3b6ef5" : "2px solid transparent" }}>{dl.label}</div>)}
        </div>
        {userStats.map(({ user, byDay }) => (
          <div key={user.id} className="tf-workload-heatmap" style={{ padding: "10px 22px", borderBottom: "1px solid var(--line-soft)", alignItems: "center" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}><Avatar user={user} size={26} /><span style={{ fontSize: 13, fontWeight: 600 }}>{user.name}</span></div>
            {byDay.map(dl => {
              const col = lc(dl.activeH, false);
              const hasActive = dl.activeH > 0;
              const hasDone   = dl.completedH > 0;
              return (
                <div key={dl.date} style={{ display: "flex", alignItems: "center", justifyContent: "center", padding: "4px 2px" }}>
                  {dl.hours > 0
                    ? <div title={dl.tasks.map(t => `${t.title} (${getHoursForDay(t, dl.date)}h)`).join("\n")}
                        style={{ width: 36, height: 36, borderRadius: 8, background: hasActive ? col + "25" : "var(--surface-2)", border: `1.5px solid ${hasActive ? col : "var(--line-strong)"}`, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: hasActive ? col : "var(--tx4)", lineHeight: 1.1 }}>
                        {hasActive && <span>{dl.activeH}h</span>}
                        {hasDone && <span style={{ fontSize: 9, color: "var(--tx4)", fontWeight: 400 }}>+{dl.completedH}✓</span>}
                      </div>
                    : <div style={{ width: 36, height: 36, borderRadius: 8, background: "var(--surface-2)", display: "flex", alignItems: "center", justifyContent: "center" }}><span style={{ fontSize: 10, color: "var(--tx5)" }}>—</span></div>}
                </div>
              );
            })}
          </div>
        ))}
        <div style={{ display: "flex", gap: 16, padding: "12px 22px", borderTop: "1px solid var(--line-soft)", alignItems: "center", flexWrap: "wrap" }}>
          <span style={{ fontSize: 11, color: "var(--tx3)", fontWeight: 600 }}>Carga activa:</span>
          {[["#3db88a","≤24h"],["#f0a030","25–35h"],["#e86c4a",">35h"]].map(([c,l]) => <div key={c} style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: "var(--tx3)" }}><div style={{ width: 12, height: 12, borderRadius: 3, background: c }} />{l}</div>)}
          {showCompleted && <span style={{ fontSize: 11, color: "var(--tx4)", marginLeft: 8 }}>· Las completadas aparecen en gris</span>}
        </div>
      </div>
    </div>
  );
};

// ─── Calendar ─────────────────────────────────────────────────────────────────
// Calendario del mes: entregas (tareas) y publicaciones (contenido) en la misma grilla, empezando el lunes
const CalendarView = ({ tasks, setTasks, pages, setPages, clients, users, tags, setTags, currentUser, addActivity, onOpenClient }) => {
  const [menuDay, setMenuDay]   = useState(null);           // día con el menú "Nueva…" abierto
  const [taskModal, setTaskModal]   = useState(null);       // { task } o { defaults }
  const [pieceModal, setPieceModal] = useState(null);       // { piece } o { defaults }
  const act = useTaskActions({ tasks, setTasks, addActivity, currentUser });
  const savePiece = (data) => {
    const editing = pieceModal?.piece;
    if (editing) setPages(prev => prev.map(p => p.id === editing.id ? { ...p, ...data } : p));
    else {
      setPages(prev => [...prev, { id: "p" + Date.now(), ...data, createdAt: Date.now() }]);
      addActivity(createEvent("task_created", `sumó la pieza "${data.title}"`, currentUser.id, { clientId: data.clientId }));
    }
    setPieceModal(null);
  };
  const today = new Date();
  const [cur, setCur] = useState({ year: today.getFullYear(), month: today.getMonth() });
  const [show, setShow] = useState("all"); // all | tasks | content
  const [clientFilter, setClientFilter] = useState("all");
  const first = new Date(cur.year, cur.month, 1);
  const lead = (first.getDay() + 6) % 7; // lunes = 0
  const dim = new Date(cur.year, cur.month + 1, 0).getDate();
  const cells = [...Array(lead).fill(null), ...Array.from({ length: dim }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  const todayKey = toYMD(today);
  const monthName = first.toLocaleDateString("es-AR", { month: "long" }).replace(/^./, c => c.toUpperCase());
  const inClient = (x) => clientFilter === "all" || x.clientId === clientFilter;
  const defClient = clientFilter !== "all" ? clientFilter : (clients.find(c => (c.status || "active") === "active") || clients[0])?.id;
  const clientOf = (id) => clients.find(c => c.id === id);
  const move = (d) => setCur(c => { const m = c.month + d; return { year: c.year + Math.floor(m / 12), month: ((m % 12) + 12) % 12 }; });
  return (
    <div>
      <PageHeader eyebrow="Calendario" title={monthName} muted={String(cur.year)}
        action={<div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="tf-icon-btn" onClick={() => move(-1)} aria-label="Mes anterior"><Icon name="chevL" size={18} /></button>
          <Btn variant="secondary" onClick={() => setCur({ year: today.getFullYear(), month: today.getMonth() })} style={{ padding: "8px 14px" }}>Hoy</Btn>
          <button className="tf-icon-btn" onClick={() => move(1)} aria-label="Mes siguiente"><Icon name="chevR" size={18} /></button>
        </div>} />
      <div className="tf-toolbar">
        <div className="tf-seg">
          {[["all", "Todo"], ["tasks", "Entregas"], ["content", "Contenido"]].map(([v, l]) => <button key={v} className={show === v ? "on" : ""} onClick={() => setShow(v)}>{l}</button>)}
        </div>
        <select className="tf-select-sm" value={clientFilter} onChange={e => setClientFilter(e.target.value)} aria-label="Filtrar por cliente">
          <option value="all">Todos los clientes</option>
          {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <p style={{ margin: "-4px 0 12px", fontSize: 13, color: "var(--tx3)" }}>Tocá <strong>+</strong> en un día para crear una tarea o una pieza con esa fecha. Tocá un evento para editarlo.</p>
      <div className="tf-cal">
        {["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"].map(d => <div key={d} className="tf-cal-dow">{d}</div>)}
        {cells.map((day, i) => {
          if (!day) return <div key={`e${i}`} className="tf-cal-cell empty" />;
          const key = `${cur.year}-${String(cur.month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
          const dt = show === "content" ? [] : tasks.filter(t => t.dueDate === key && inClient(t));
          const dp = show === "tasks" ? [] : pages.filter(inClient).flatMap(p => pieceEvents(p).map(e => ({ ...e, p }))).filter(e => e.date === key);
          return (
            <div key={key} className={`tf-cal-cell${key === todayKey ? " today" : ""}`}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", position: "relative" }}>
                <div className="tf-cal-day tf-num">{day}</div>
                <button className="tf-cal-add" onClick={() => setMenuDay(menuDay === key ? null : key)} aria-label={`Agregar el ${day}`} aria-expanded={menuDay === key} title="Agregar"><Icon name="plus" size={13} /></button>
                {menuDay === key && <>
                  <div style={{ position: "fixed", inset: 0, zIndex: 40 }} onClick={() => setMenuDay(null)} />
                  <div className="tf-menu" role="menu">
                    <button role="menuitem" onClick={() => { setMenuDay(null); setTaskModal({ defaults: { dueDate: key, clientId: defClient } }); }}><Icon name="tasks" size={14} /> Tarea</button>
                    <button role="menuitem" onClick={() => { setMenuDay(null); setPieceModal({ defaults: { date: key, clientId: defClient } }); }}><Icon name="edit" size={14} /> Contenido</button>
                  </div>
                </>}
              </div>
              {dt.map(t => { const c = clientOf(t.clientId); return (
                <button key={t.id} className="tf-chip" onClick={() => setTaskModal({ task: t })} title={`${t.title} · ${c?.name || ""}`} style={{ opacity: t.status === "done" ? .5 : 1, textDecoration: t.status === "done" ? "line-through" : "none" }}>
                  <ClientDot client={c} size={6} /><span>{t.title}</span>
                </button>
              ); })}
              {dp.map(({ p, ...e }) => { const c = clientOf(p.clientId); return (
                <button key={e.id} className="tf-chip" onClick={() => setPieceModal({ piece: p })} title={`${e.label}: ${p.title} · ${c?.name || ""}`}
                  style={{ opacity: e.done ? .5 : 1, textDecoration: e.done ? "line-through" : "none" }}>
                  <span style={{ color: e.color, fontWeight: 700 }}>{e.label}</span><span>{p.title}</span>
                </button>
              ); })}
            </div>
          );
        })}
      </div>
      {taskModal && <TaskModal task={taskModal.task || null} defaults={taskModal.defaults} clients={clients} users={users} tags={tags} setTags={setTags} currentUser={currentUser}
        onSave={form => { act.save(taskModal.task || null, form); setTaskModal(null); }} onClose={() => setTaskModal(null)} />}
      {pieceModal && <PieceModal piece={pieceModal.piece} defaults={pieceModal.defaults} clients={clients} users={users} currentUser={currentUser}
        onSave={savePiece} onClose={() => setPieceModal(null)} />}
    </div>
  );
};

// ─── Settings View ────────────────────────────────────────────────────────────
const SettingsView = ({ users, onSaveUser, clients, setClients, currentUser, onExport, onImport }) => {
  const importRef = useRef();
  const [editingUser, setEditingUser] = useState(null);
  const [form, setForm]               = useState(null);
  const [savingUser, setSavingUser]   = useState(false);
  const openEdit  = (u) => { setEditingUser(u); setForm({ name: u.name, color: u.color, role: u.role || "member", allowedClients: u.allowedClients || [] }); };
  const saveUser  = async () => {
    setSavingUser(true);
    const name = form.name.trim() || editingUser.name;
    try { await onSaveUser({ ...editingUser, ...form, name, avatar: name.slice(0, 2).toUpperCase() }); setEditingUser(null); }
    catch (e) { window.alert("No se pudo guardar: " + e.message); }
    finally { setSavingUser(false); }
  };
  const toggleC   = (cid) => setForm(f => ({ ...f, allowedClients: f.allowedClients.includes(cid) ? f.allowedClients.filter(x => x !== cid) : [...f.allowedClients, cid] }));
  const genToken  = (cid) => { const tok = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, ""); /* 64 caracteres aleatorios */ setClients(prev => prev.map(c => c.id === cid ? { ...c, publicToken: tok } : c)); };
  const revokeT   = (cid) => setClients(prev => prev.map(c => c.id === cid ? { ...c, publicToken: null } : c));
  const base      = window.location.origin + window.location.pathname;
  return (
    <div>
      <PageHeader eyebrow="Ajustes" title="Equipo y accesos" sub="Solo lo ven los administradores. Los usuarios nuevos se crean en Supabase (Authentication → Add user) y aparecen acá como Miembro." />
      <h3 style={{ fontSize: 17, fontWeight: 600, marginBottom: 14 }}>Usuarios y permisos</h3>
      <div style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden", marginBottom: 32 }}>
        {users.map((u, i) => (
          <div key={u.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "14px 20px", borderBottom: i < users.length-1 ? "1px solid var(--line-soft)" : "none" }}>
            <Avatar user={u} size={36} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 700 }}>{u.name}</div>
              <div style={{ fontSize: 12, color: "var(--tx3)" }}>{u.email}</div>
              {u.role === "member" && (u.allowedClients||[]).length > 0 && <div style={{ fontSize: 11, color: "var(--tx3)", marginTop: 3 }}>Clientes: {(u.allowedClients||[]).map(cid => clients.find(c=>c.id===cid)?.name).filter(Boolean).join(", ")}</div>}
              {u.role !== "admin" && (u.role === "partner" || !(u.allowedClients||[]).length) && <div style={{ fontSize: 11, color: "#3db88a", marginTop: 3 }}>Acceso a todos los clientes</div>}
            </div>
            <span style={{ fontSize: 11, fontWeight: 700, color: roleOf(u).color, background: roleOf(u).color + "14", padding: "3px 10px", borderRadius: 20 }}>{roleOf(u).label}</span>
            {<button onClick={() => openEdit(u)} style={{ background: "none", border: "1.5px solid var(--line)", borderRadius: 8, padding: "6px 12px", cursor: "pointer", fontSize: 12, fontFamily: "inherit", color: "var(--tx2)" }}>Editar</button>}
          </div>
        ))}
      </div>
      <h3 style={{ fontSize: 17, fontWeight: 600, marginBottom: 6 }}>Links públicos por cliente</h3>
      <p style={{ fontSize: 13, color: "var(--tx3)", marginBottom: 14 }}>Compartí las tareas activas y el contenido de un cliente sin necesidad de login.</p>
      <div style={{ background: "var(--surface)", borderRadius: 16, overflow: "hidden" }}>
        {clients.map((c, i) => {
          const link = c.publicToken ? `${base}?client=${c.publicToken}` : null;
          return (
            <div key={c.id} style={{ padding: "14px 20px", borderBottom: i < clients.length-1 ? "1px solid var(--line-soft)" : "none" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: link ? 10 : 0 }}>
                <div style={{ width: 10, height: 10, borderRadius: "50%", background: c.color }} />
                <span style={{ fontWeight: 600, fontSize: 14, flex: 1 }}>{c.name}</span>
                {link
                  ? <button onClick={() => revokeT(c.id)} style={{ background: "none", border: "1.5px solid #e86c4a30", borderRadius: 8, padding: "6px 12px", cursor: "pointer", fontSize: 12, fontFamily: "inherit", color: "#e86c4a" }}>Revocar</button>
                  : <button onClick={() => genToken(c.id)} style={{ background: "#3b6ef5", border: "none", borderRadius: 8, padding: "6px 12px", cursor: "pointer", fontSize: 12, fontFamily: "inherit", color: "#fff", fontWeight: 600 }}>Generar link</button>}
              </div>
              {link && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, background: "var(--bg)", borderRadius: 8, padding: "8px 12px" }}>
                  <span style={{ fontSize: 12, color: "var(--tx2)", flex: 1, wordBreak: "break-all" }}>{link}</span>
                  <button onClick={() => navigator.clipboard.writeText(link)} style={{ background: "none", border: "1.5px solid var(--line)", borderRadius: 6, padding: "4px 10px", cursor: "pointer", fontSize: 11, fontFamily: "inherit", color: "var(--tx3)", whiteSpace: "nowrap" }}>Copiar</button>
                  <a href={link} target="_blank" rel="noreferrer" style={{ background: "none", border: "1.5px solid var(--line)", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontFamily: "inherit", color: "var(--tx3)", textDecoration: "none", whiteSpace: "nowrap" }}>Abrir</a>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <h3 style={{ fontSize: 17, fontWeight: 600, margin: "32px 0 6px" }}>Copias de seguridad</h3>
      <p style={{ fontSize: 13, color: "var(--tx3)", marginBottom: 14 }}>Descargá un backup completo cada semana y guardalo en Drive. Restaurar reemplaza los datos de todo el equipo.</p>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <Btn onClick={onExport}>Descargar backup (.json)</Btn>
        <Btn variant="danger" onClick={() => importRef.current.click()}>Restaurar desde backup…</Btn>
        <input ref={importRef} type="file" accept="application/json,.json" style={{ display: "none" }} onChange={e => { const f = e.target.files[0]; if (f) onImport(f); e.target.value = ""; }} />
      </div>
      {editingUser && form && (
        <Modal title={`Editar: ${editingUser.name}`} onClose={() => setEditingUser(null)}>
          <Input label="Nombre" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
          <div style={{ marginBottom: 16 }}>
            <label className="tf-label">Color</label>
            <div style={{ display: "flex", gap: 6 }}>{TAG_PALETTE.map(c => <button key={c} onClick={() => setForm(f => ({ ...f, color: c }))} style={{ width: 22, height: 22, borderRadius: "50%", background: c, border: form.color === c ? "2.5px solid var(--inv)" : "2px solid #fff", cursor: "pointer", boxShadow: "0 0 0 1px var(--line-strong)" }} />)}</div>
          </div>
          <div style={{ marginBottom: 16 }}>
            <label className="tf-label">Rol</label>
            <div style={{ display: "flex", gap: 8 }}>
              {["admin","partner","member"].map(r => <button key={r} disabled={editingUser.id === currentUser.id && r !== "admin"} onClick={() => setForm(f => ({ ...f, role: r }))} style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: `1.5px solid ${form.role === r ? "#3b6ef5" : "var(--line)"}`, background: form.role === r ? "#3b6ef510" : "var(--surface)", color: form.role === r ? "#3b6ef5" : "var(--tx3)", fontWeight: form.role === r ? 700 : 500, fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>{ROLES[r].long}</button>)}
            </div>
            <p style={{ margin: "8px 0 0", fontSize: 11, color: "var(--tx3)" }}>{ROLES[form.role]?.desc}</p>
          </div>
          {form.role === "member" && (
            <div style={{ marginBottom: 20 }}>
              <label className="tf-label">Clientes visibles</label>
              <p style={{ margin: "0 0 10px", fontSize: 12, color: "var(--tx3)" }}>Sin selección = ve todos los clientes.</p>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {clients.map(c => { const active = (form.allowedClients||[]).includes(c.id); return (
                  <button key={c.id} onClick={() => toggleC(c.id)} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderRadius: 10, border: `1.5px solid ${active ? c.color : "var(--line)"}`, background: active ? c.color+"10" : "var(--field)", cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
                    <div style={{ width: 10, height: 10, borderRadius: "50%", background: c.color }} />
                    <span style={{ fontSize: 13, fontWeight: active ? 700 : 500, color: active ? c.color : "var(--tx2)", flex: 1 }}>{c.name}</span>
                    {active && <span style={{ fontSize: 11, color: c.color }}>✓</span>}
                  </button>
                ); })}
              </div>
            </div>
          )}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <Btn variant="secondary" onClick={() => setEditingUser(null)}>Cancelar</Btn>
            <Btn onClick={saveUser} disabled={savingUser}>{savingUser ? "Guardando…" : "Guardar"}</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
};

// ─── Sidebar Content ──────────────────────────────────────────────────────────
const SidebarContent = ({ navItems, activeSection, navigate, setSidebarOpen, currentUser, theme, onToggleTheme, onLogout, onChangePassword }) => (
  <>
    <div style={{ padding: "30px 24px 28px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
        <NistaLogo height={20} />
        <span style={{ fontSize: 13, color: "var(--tx3)", fontWeight: 500 }}>TeamFlow</span>
      </div>
      <button onClick={() => setSidebarOpen(false)} className="tf-hamburger-close tf-icon-btn" aria-label="Cerrar menú"><Icon name="x" size={18} /></button>
    </div>
    <nav style={{ padding: "0 12px", flex: 1, overflowY: "auto" }}>
      {navItems.map(item => {
        const active = activeSection === item.id || (activeSection === "client-detail" && item.id === "clients");
        return (
          <button key={item.id} onClick={() => navigate(item.id)} className={`tf-nav-btn${active ? " active" : ""}`} aria-current={active ? "page" : undefined}>
            <Icon name={item.icon} size={17} />{item.label}
          </button>
        );
      })}
    </nav>
    <div style={{ padding: "16px 12px 20px" }}>
      <button onClick={onToggleTheme} className="tf-side-link">
        <Icon name={theme === "dark" ? "sun" : "moon"} size={15} /> {theme === "dark" ? "Modo claro" : "Modo noche"}
      </button>
      <button onClick={onChangePassword} className="tf-side-link"><Icon name="key" size={15} /> Cambiar contraseña</button>
      <button onClick={onLogout} className="tf-side-link"><Icon name="logout" size={15} /> Cerrar sesión</button>
      <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "14px 4px 0", padding: "14px 8px 0", borderTop: "1px solid var(--line)" }}>
        <Avatar user={currentUser} size={32} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>{currentUser.name}</div>
          <div style={{ fontSize: 12, color: "var(--tx3)" }}>{roleOf(currentUser).label}</div>
        </div>
      </div>
    </div>
  </>
);

// ─── App Shell ────────────────────────────────────────────────────────────────
export default function App() {
  const [theme, toggleTheme] = useTheme();
  const publicToken = new URLSearchParams(window.location.search).get("client");
  return (
    <>
      <GlobalStyles />
      {!supabase ? <div style={{ padding: 40 }}>Falta configurar VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY.</div>
        : publicToken ? <PublicView token={publicToken} />
        : <TeamFlowApp theme={theme} toggleTheme={toggleTheme} />}
    </>
  );
}

function TeamFlowApp({ theme, toggleTheme }) {
  // ─── Sesión (Supabase Auth) ──────────────────────────────────────────────
  const [session, setSession]       = useState(undefined); // undefined = verificando
  const [recovering, setRecovering] = useState(false);
  const [showPwModal, setShowPwModal] = useState(false);
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === "PASSWORD_RECOVERY") setRecovering(true);
    });
    return () => sub.subscription.unsubscribe();
  }, []);
  const userId = session?.user?.id;

  const [loading, setLoading]               = useState(true);
  // Navegación con dirección propia (#/clientes/c123): se puede compartir el link y usar "atrás"
  const SLUGS = { home: "inicio", clients: "clientes", tasks: "tareas", meetings: "reuniones", workload: "carga", calendar: "calendario", activity: "actividad", settings: "ajustes" };
  const parseHash = () => {
    const [, sec, id, sub] = (window.location.hash.match(/^#\/([^/]+)(?:\/([^/?]+))?(?:\/([^/?]+))?/) || []);
    const section = Object.keys(SLUGS).find(k => SLUGS[k] === sec) || "home";
    return section === "clients" && id ? { section: "client-detail", clientId: decodeURIComponent(id), tab: sub || null } : { section, clientId: null, tab: null };
  };
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const go = (section, clientId, tab) => {
    const hash = section === "client-detail" ? `#/clientes/${encodeURIComponent(clientId)}${tab ? `/${tab}` : ""}` : `#/${SLUGS[section] || "inicio"}`;
    if (window.location.hash !== hash) window.location.hash = hash; else setRoute(parseHash());
    window.scrollTo?.(0, 0);
  };
  const activeSection = route.section;
  const setActiveSection = (section) => go(section);

  const [users,    setUsers]        = useState([]);
  const [clients,  setClients]      = useState([]);
  const [tasks,    setTasks]        = useState([]);
  const [pages,    setPages]        = useState([]);
  const [tags,     setTags]         = useState([]);
  const [meetings, setMeetings]     = useState([]);
  const [activity, setActivity]     = useState([]);

  // La actividad solo se agrega (nunca se reescribe ni se borra desde la app)
  const addActivity = (event) => {
    setActivity(prev => [event, ...prev].slice(0, 200));
    activityApi.add(event).catch(e => console.warn("No se pudo registrar actividad", e));
  };

  // ─── Sincronización segura con Supabase ──────────────────────────────────
  // `synced` guarda lo último que sabemos que está en Supabase, por tabla.
  // Solo se escriben DIFERENCIAS: lo que cambió se actualiza y solo se borra lo que
  // alguien borró en esta sesión. Si una tabla nunca cargó bien, no se escribe nada.
  // Las escrituras van en fila (una tras otra) para respetar el orden cliente → tareas.
  const synced   = useRef({});
  const pending  = useRef(0);
  const writeSeq = useRef(0);
  const queue    = useRef(Promise.resolve());
  const [loadError, setLoadError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const setters = { "tf-clients": setClients, "tf-tasks": setTasks, "tf-pages": setPages, "tf-tags": setTags, "tf-meetings": setMeetings };

  const doSync = async (key, value) => {
    const prev = synced.current[key];
    if (!prev) return; // nunca se cargó bien → jamás escribir
    const next    = toSnapshot(value);
    const changed = value.filter(i => prev.get(i.id) !== next.get(i.id));
    const removed = [...prev.keys()].filter(id => !next.has(id));
    if (!changed.length && !removed.length) return;
    synced.current[key] = next;
    writeSeq.current++;
    try {
      await storage.upsert(key, changed);
      await storage.remove(key, removed);
      setSaveError(null);
    } catch (e) {
      console.error("Error guardando", key, e);
      // Marcamos esos ítems como pendientes para reintentar
      const cur = synced.current[key];
      changed.forEach(i => prev.has(i.id) ? cur.set(i.id, prev.get(i.id)) : cur.delete(i.id));
      removed.forEach(id => cur.set(id, prev.get(id)));
      setSaveError(/row-level security|permission/i.test(e.message)
        ? "No tenés permiso para hacer ese cambio. No se guardó."
        : "Hay cambios sin guardar: no se pudo conectar con la base de datos. Se reintentará automáticamente.");
    }
  };
  const syncTable = (key, value) => {
    pending.current++;
    queue.current = queue.current.then(() => doSync(key, value)).catch(() => {}).finally(() => { pending.current--; });
    return queue.current;
  };

  const resetData = () => {
    synced.current = {};
    setClients([]); setTasks([]); setPages([]); setTags([]); setMeetings([]); setActivity([]); setUsers([]);
  };

  const loadAll = async () => {
    setLoadError(null);
    try {
      const [profiles, act, ...results] = await Promise.all([profilesApi.list(), activityApi.list(), ...DATA_KEYS.map(k => storage.get(k))]);
      DATA_KEYS.forEach((k, i) => { synced.current[k] = toSnapshot(results[i]); setters[k](results[i]); });
      setUsers(profiles); setActivity(act);
      setLoading(false);
    } catch (e) {
      console.error("Error cargando datos", e);
      setLoadError(e.message || String(e)); // NO pasamos a loading=false → no se guarda nada encima
    }
  };
  useEffect(() => {
    resetData(); setLoading(true);
    if (userId) loadAll();
  }, [userId]);

  // Polling — trae cambios de otros usuarios cada 15s
  const localRef = useRef({ clients, tasks, pages, tags, meetings, activity, users });
  useEffect(() => { localRef.current = { clients, tasks, pages, tags, meetings, activity, users }; }, [clients, tasks, pages, tags, meetings, activity, users]);
  useEffect(() => {
    if (loading) return;
    const localOf = { "tf-clients": "clients", "tf-tasks": "tasks", "tf-pages": "pages", "tf-tags": "tags", "tf-meetings": "meetings" };
    const sameAsSnapshot = (key, arr) => { const snap = synced.current[key]; if (!snap || snap.size !== arr.length) return false; return arr.every(i => snap.get(i.id) === JSON.stringify(i)); };
    const poll = async () => {
      // 1) Reintentar lo que haya quedado sin guardar
      for (const k of DATA_KEYS) await syncTable(k, localRef.current[localOf[k]]);
      // 2) Traer lo remoto, sin pisar cambios locales en vuelo
      const seqAtStart = writeSeq.current;
      let profiles, act, results;
      try { [profiles, act, ...results] = await Promise.all([profilesApi.list(), activityApi.list(), ...DATA_KEYS.map(k => storage.get(k))]); }
      catch (e) { console.warn("poll failed", e); return; }
      if (JSON.stringify(profiles) !== JSON.stringify(localRef.current.users)) setUsers(profiles);
      if (act.length && act[0]?.id !== localRef.current.activity[0]?.id) setActivity(act);
      if (pending.current > 0 || writeSeq.current !== seqAtStart) return;
      DATA_KEYS.forEach((k, i) => {
        const local = localRef.current[localOf[k]];
        if (!sameAsSnapshot(k, local)) return;     // hay cambios locales sin subir
        if (sameAsSnapshot(k, results[i])) return; // nada nuevo
        synced.current[k] = toSnapshot(results[i]);
        setters[k](results[i]);
      });
    };
    const id = setInterval(poll, 15000);
    const onFocus = () => { if (document.visibilityState === "visible") poll(); };
    document.addEventListener("visibilitychange", onFocus);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onFocus); };
  }, [loading]);

  // Guardar en Supabase solo las diferencias (el orden importa: clientes primero)
  useEffect(() => { if (!loading) syncTable("tf-clients",  clients);  }, [clients,  loading]);
  useEffect(() => { if (!loading) syncTable("tf-tags",     tags);     }, [tags,     loading]);
  useEffect(() => { if (!loading) syncTable("tf-tasks",    tasks);    }, [tasks,    loading]);
  useEffect(() => { if (!loading) syncTable("tf-pages",    pages);    }, [pages,    loading]);
  useEffect(() => { if (!loading) syncTable("tf-meetings", meetings); }, [meetings, loading]);

  // Copia local automática (cada navegador guarda la última versión que vio; se borra al cerrar sesión)
  const allData = () => ({ clients, tasks, pages, tags, meetings });
  useEffect(() => {
    if (loading) return;
    const t = setTimeout(() => saveLocalBackup(allData()), 2000);
    return () => clearTimeout(t);
  }, [clients, tasks, pages, tags, meetings, loading]);

  const exportBackup = () => downloadJSON({ app: "teamflow", version: 2, exportedAt: new Date().toISOString(), data: { ...allData(), activity } }, `teamflow-backup-${toYMD(new Date())}.json`);
  const importBackup = (file) => {
    const r = new FileReader();
    r.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target.result);
        const d = parsed.data || parsed;
        if (!Array.isArray(d.clients) || !Array.isArray(d.tasks)) throw new Error("El archivo no parece un backup de TeamFlow");
        const resumen = `${d.clients.length} clientes, ${d.tasks.length} tareas, ${(d.meetings || []).length} reuniones, ${(d.pages || []).length} páginas`;
        if (!window.confirm(`Vas a restaurar este backup (${resumen}).\n\nEsto REEMPLAZA los datos actuales para todo el equipo. ¿Continuar?`)) return;
        setClients(d.clients); setTags(d.tags || []); setTasks(d.tasks); setPages(d.pages || []); setMeetings(d.meetings || []);
      } catch (e) { window.alert("No se pudo importar: " + e.message); }
    };
    r.readAsText(file);
  };

  // Borrar cliente: la base borra en cascada sus tareas, páginas, etiquetas y reuniones
  const deleteClient = (cid) => {
    setClients(p => p.filter(c => c.id !== cid));
    const drop = (set) => set(p => p.filter(x => x.clientId !== cid));
    drop(setTags); drop(setTasks); drop(setPages); drop(setMeetings);
    if (route.clientId === cid) go("clients");
  };

  const saveUser = async (u) => { await profilesApi.update(u.id, u); setUsers(prev => prev.map(x => x.id === u.id ? { ...x, ...u } : x)); };

  const logout = async () => { clearLocalBackup(); await supabase.auth.signOut(); };

  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Igual que setTasks, pero anota blockedAt / doneAt cuando cambia el estado
  const setTasksTracked = (updater) => setTasks(prev => {
    const next = typeof updater === "function" ? updater(prev) : updater;
    return next.map(t => {
      const old = prev.find(o => o.id === t.id);
      if (t.status === "blocked" && old?.status !== "blocked" && !t.blockedAt) return { ...t, blockedAt: Date.now() };
      if (t.status !== "blocked" && t.blockedAt) { const { blockedAt, ...rest } = t; return rest; }
      if (t.status === "done" && old?.status !== "done" && !t.doneAt) return { ...t, doneAt: Date.now() };
      return t;
    });
  });

  // ─── Pantallas previas ───────────────────────────────────────────────────
  if (recovering) return (
    <AuthCard subtitle="Creá tu contraseña nueva">
      <PasswordForm onDone={() => { setRecovering(false); window.history.replaceState(null, "", window.location.pathname); }} />
    </AuthCard>
  );
  if (session === undefined) return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "var(--font)", color: "var(--tx3)" }}>Cargando TeamFlow...</div>;
  if (!session) return <LoginScreen />;

  if (loading) {
    if (loadError) {
      const local = readLocalBackup();
      return (
        <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--bg)", fontFamily: "var(--font)", padding: 20 }}>
          <div style={{ maxWidth: 440, background: "var(--surface)", borderRadius: 16, padding: "32px 28px", boxShadow: "0 8px 40px rgba(0,0,0,0.07)" }}>
            <h2 style={{ margin: "0 0 8px", fontSize: 20, fontFamily: "var(--font)" }}>No se pudo conectar con la base de datos</h2>
            <p style={{ margin: "0 0 12px", fontSize: 14, color: "var(--tx2)", lineHeight: 1.6 }}>TeamFlow no cargó nada para no pisar la información guardada. Probá de nuevo en unos minutos o revisá el estado del proyecto en Supabase.</p>
            <p style={{ margin: "0 0 20px", fontSize: 11, color: "var(--tx3)", wordBreak: "break-all" }}>{loadError}</p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <Btn onClick={loadAll}>Reintentar</Btn>
              {local && <Btn variant="secondary" onClick={() => downloadJSON({ app: "teamflow", version: 2, exportedAt: local.savedAt, data: local.data }, `teamflow-copia-local-${local.savedAt.slice(0, 10)}.json`)}>Descargar copia local ({new Date(local.savedAt).toLocaleDateString("es-AR")})</Btn>}
              <Btn variant="secondary" onClick={logout}>Cerrar sesión</Btn>
            </div>
          </div>
        </div>
      );
    }
    return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "var(--font)", color: "var(--tx3)" }}>Cargando TeamFlow...</div>;
  }

  const currentUser = users.find(u => u.id === userId);
  if (!currentUser) return (
    <AuthCard subtitle="Tu usuario no tiene perfil">
      <p style={{ fontSize: 13, color: "var(--tx2)", lineHeight: 1.6 }}>Pedile a un administrador que revise tu usuario en Supabase.</p>
      <Btn variant="secondary" onClick={logout}>Cerrar sesión</Btn>
    </AuthCard>
  );

  const isAdmin   = currentUser.role === "admin";
  const canManage = currentUser.role === "admin" || currentUser.role === "partner";

  const visibleClients = canManage
    ? clients
    : clients.filter(c => {
        const u = users.find(u => u.id === currentUser.id);
        return !u?.allowedClients?.length || u.allowedClients.includes(c.id);
      });

  const navItems = [
    { id: "home",     label: "Inicio",     icon: "home" },
    { id: "clients",  label: "Clientes",   icon: "clients" },
    { id: "tasks",    label: "Tareas",     icon: "tasks" },
    { id: "meetings", label: "Reuniones",  icon: "meeting" },
    { id: "workload", label: "Carga",      icon: "workload" },
    { id: "calendar", label: "Calendario", icon: "calendar" },
    { id: "activity", label: "Actividad",  icon: "activity" },
    ...(isAdmin ? [{ id: "settings", label: "Ajustes", icon: "settings" }] : []),
  ];

  const navigate = (id) => { go(id); setSidebarOpen(false); };
  const selectedClient = route.clientId ? visibleClients.find(c => c.id === route.clientId) : null;

  const renderContent = () => {
    if (activeSection === "client-detail" && selectedClient)
      return <ClientDetail key={selectedClient.id} initialTab={route.tab} client={selectedClient} clients={visibleClients} setClients={setClients} tasks={tasks} setTasks={setTasksTracked} pages={pages} setPages={setPages} meetings={meetings} setMeetings={setMeetings} tags={tags} setTags={setTags} users={users} currentUser={currentUser} onBack={() => setActiveSection("clients")} addActivity={addActivity} />;
    switch (activeSection) {
      case "home":     return <Dashboard tasks={tasks} setTasks={setTasksTracked} clients={visibleClients} users={users} tags={tags} setTags={setTags} pages={pages} setPages={setPages} meetings={meetings} activity={activity} setActiveSection={setActiveSection} openClient={(id, tab) => go("client-detail", id, tab)} currentUser={currentUser} addActivity={addActivity} />;
      case "clients":  return <ClientsView clients={visibleClients} setClients={setClients} onDeleteClient={deleteClient} canManage={canManage} tasks={tasks} pages={pages} meetings={meetings} openClient={id => go("client-detail", id)} />;
      case "tasks":    return <TasksView tasks={tasks} setTasks={setTasksTracked} clients={visibleClients} users={users} tags={tags} setTags={setTags} currentUser={currentUser} addActivity={addActivity} />;
      case "meetings": return <MeetingsView meetings={meetings} setMeetings={setMeetings} clients={visibleClients} users={users} tasks={tasks} setTasks={setTasksTracked} currentUser={currentUser} addActivity={addActivity} />;
      case "workload": return <WorkloadView tasks={tasks} users={users} clients={visibleClients} />;
      case "calendar": return <CalendarView tasks={tasks} setTasks={setTasksTracked} pages={pages} setPages={setPages} clients={visibleClients} users={users} tags={tags} setTags={setTags} currentUser={currentUser} addActivity={addActivity} onOpenClient={(id, tab) => go("client-detail", id, tab)} />;
      case "activity": return <ActivityView activity={activity} users={users} clients={visibleClients} tasks={tasks} />;
      case "settings": return isAdmin ? <SettingsView users={users} onSaveUser={saveUser} clients={clients} setClients={setClients} currentUser={currentUser} onExport={exportBackup} onImport={importBackup} /> : null;
      case "client-detail": return <div><PageHeader eyebrow="Clientes" title="No encontramos este cliente" sub="Puede que se haya borrado o que no tengas acceso." /><Btn variant="secondary" onClick={() => go("clients")}>Volver a clientes</Btn></div>;
      default: return null;
    }
  };

  return (
    <div className="tf-shell">

      {/* Mobile overlay */}
      {sidebarOpen && <div className="tf-overlay" onClick={() => setSidebarOpen(false)} />}

      {/* Sidebar */}
      <div className={`tf-sidebar${sidebarOpen ? " open" : ""}`}>
        <SidebarContent navItems={navItems} activeSection={activeSection} navigate={navigate} setSidebarOpen={setSidebarOpen} currentUser={currentUser} theme={theme} onToggleTheme={toggleTheme} onLogout={logout} onChangePassword={() => { setShowPwModal(true); setSidebarOpen(false); }} />
      </div>

      {/* Right side */}
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
        {/* Mobile top bar */}
        <div className="tf-topbar">
          <button onClick={() => setSidebarOpen(true)} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--tx)", padding: 4, display: "flex" }}>
            <svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M3 12h18M3 6h18M3 18h18" />
            </svg>
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <NistaLogo height={16} />
            <span style={{ fontSize: 13, color: "var(--tx3)", fontWeight: 500 }}>TeamFlow</span>
          </div>
          <Avatar user={currentUser} size={30} />
        </div>

        {showPwModal && (
          <Modal title="Cambiar contraseña" onClose={() => setShowPwModal(false)}>
            <PasswordForm onDone={() => { setShowPwModal(false); window.alert("Contraseña actualizada."); }} onCancel={() => setShowPwModal(false)} />
          </Modal>
        )}
        <main className="tf-main">
          {saveError && <div style={{ marginBottom: 16, padding: "10px 14px", borderRadius: 10, background: "var(--danger-bg)", border: "1px solid var(--danger-line)", color: "#c0502f", fontSize: 13, fontWeight: 600 }}>{saveError}</div>}
          {renderContent()}
        </main>
      </div>
    </div>
  );
}
