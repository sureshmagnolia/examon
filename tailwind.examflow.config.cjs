// Tailwind build for the main ExamFlow page (index.html). Replaces the in-browser
// tailwind.js compiler (~400 KB of JavaScript that re-generates all styles on every
// page load) with one small prebuilt stylesheet.
// Rebuild after adding new Tailwind classes to index.html or the scripts it loads:
//   npm run build:css
/** @type {import('tailwindcss').Config} */
module.exports = {
    content: [
        './index.html',
        './app.js',
        './session_export.js',
        './ui-modal.js',
        './drive_sync.js',
        './remuneration.js',
        './university_proforma.js',
        './sde_proforma.js',
        './excel_extraction.js',
        './supabase-bridge.js',
        './main.py'
    ],
    theme: { extend: {} },
    plugins: []
};
