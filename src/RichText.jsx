import { useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { TaskList, TaskItem } from "@tiptap/extension-list";
import { Placeholder } from "@tiptap/extensions";

// la búsqueda y el link público. Nunca se inserta HTML crudo en la página.
const textToDoc = (text) => ({ type: "doc", content: (text || "").split("\n").map(line => line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" }) });
const editorExtensions = (placeholder, editable) => [
  StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: !editable, autolink: true, defaultProtocol: "https", HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" } } }),
  TaskList, TaskItem.configure({ nested: true }),
  Placeholder.configure({ placeholder }),
];
const EDITOR_TOOLS = [
  { label: "Título", icon: "H1", run: e => e.chain().focus().toggleHeading({ level: 2 }).run(), active: e => e.isActive("heading", { level: 2 }) },
  { label: "Subtítulo", icon: "H2", run: e => e.chain().focus().toggleHeading({ level: 3 }).run(), active: e => e.isActive("heading", { level: 3 }) },
  { label: "Negrita", icon: "B", run: e => e.chain().focus().toggleBold().run(), active: e => e.isActive("bold"), style: { fontWeight: 800 } },
  { label: "Cursiva", icon: "I", run: e => e.chain().focus().toggleItalic().run(), active: e => e.isActive("italic"), style: { fontStyle: "italic" } },
  { label: "Lista", icon: "•", run: e => e.chain().focus().toggleBulletList().run(), active: e => e.isActive("bulletList") },
  { label: "Lista numerada", icon: "1.", run: e => e.chain().focus().toggleOrderedList().run(), active: e => e.isActive("orderedList") },
  { label: "Checklist", icon: "☐", run: e => e.chain().focus().toggleTaskList().run(), active: e => e.isActive("taskList") },
  { label: "Cita", icon: "❝", run: e => e.chain().focus().toggleBlockquote().run(), active: e => e.isActive("blockquote") },
  { label: "Separador", icon: "—", run: e => e.chain().focus().setHorizontalRule().run(), active: () => false },
];
const Editor = ({ doc, text, onChange, placeholder = "Escribí acá… (# título, - lista, [] checklist)" }) => {
  const [, force] = useState(0);
  const editor = useEditor({
    extensions: editorExtensions(placeholder, true),
    content: doc || textToDoc(text),
    onUpdate: ({ editor }) => onChange({ doc: editor.getJSON(), text: editor.getText({ blockSeparator: "\n" }) }),
    onSelectionUpdate: () => force(n => n + 1),
  });
  return (
      <div className="tf-editor">
        <div className="tf-editor-bar" role="toolbar" aria-label="Formato">
          {EDITOR_TOOLS.map(t => (
            <button key={t.label} type="button" title={t.label} aria-label={t.label} aria-pressed={editor ? t.active(editor) : false}
              className={editor && t.active(editor) ? "on" : ""} style={t.style} onMouseDown={e => e.preventDefault()} onClick={() => editor && t.run(editor)}>{t.icon}</button>
          ))}
        </div>
        <EditorContent editor={editor} className="tf-prose" />
      </div>
  );
};
const Viewer = ({ doc, text }) => {
  const editor = useEditor({ extensions: editorExtensions("", false), content: doc || textToDoc(text), editable: false }, [JSON.stringify(doc || null), text]);
  return <EditorContent editor={editor} className="tf-prose tf-prose-view" />;
};


export default function RichText({ mode, ...props }) {
  return mode === "view" ? <Viewer {...props} /> : <Editor {...props} />;
}
