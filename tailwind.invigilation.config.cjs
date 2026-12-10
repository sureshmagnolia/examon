// Tailwind build for the Invigilation Portal (replaces the in-browser tailwind.js compiler
// on invigilation.html: ~10x less CSS to download and no style compilation on phones).
// Rebuild after adding new Tailwind classes to invigilation.html / invigilation.js:
//   npm run build:css
/** @type {import('tailwindcss').Config} */
module.exports = {
    content: [
        './invigilation.html',
        './invigilation.js',
        './ui-modal.js',
        './drive_sync.js',
        './supabase-bridge.js'
    ],
    theme: { extend: {} },
    plugins: []
};
