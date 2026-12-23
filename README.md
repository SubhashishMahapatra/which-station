# Which station

Shows the Mumbai local station you are at, the next one and the one you just left. Plain HTML and JavaScript, no build step, no server code. Your location stays on the phone.

## Put it online once

GPS and offline mode need an https address, so opening `index.html` as a file will not work. Host this folder on any static host, for example Netlify, GitHub Pages or Azure Static Web Apps. All paths are relative, so a subfolder works.

## Install on the phone

1. Open the https link and tap **Find my station**. Allow precise location.
2. Android Chrome: menu, then **Add to Home screen** or **Install app**. iPhone Safari: Share, then **Add to Home Screen**.
3. Open it once from the new icon with internet on. Options should say "Saved on this phone". After that it opens offline.

## Files

- `stations.js`: stations and lines. Rows ending in `1` have approximate positions.
- `engine.js`: turns GPS points into line, direction, next and previous station.
- `index.html`: the screen.
- `sw.js`: offline copy. Change `VERSION` whenever you change any file, or phones keep the old one.

Station data: mostly from datameet/railways on GitHub. Font: Anek Latin (see FONT-LICENSE.txt).
