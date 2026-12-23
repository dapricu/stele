# stele.lumirogue.com

Plain HTML, CSS and JavaScript in `site/`: no build step, no trackers and no
requests to other servers. To see it locally:

```sh
python -m http.server 4173 --directory website/site
```

`site/og.png` is the social card. Its source is in `tools/`.

## Publish

First time, on the server and at the DNS provider:

1. DNS: an `A` record for `stele`, with the same address as `lumirogue.com`.
2. `docker network create stele-edge`, and add that network to the server's Caddy.
3. In the server's Caddyfile, then reload it:

   ```
   stele.lumirogue.com {
   	reverse_proxy stele-web:8080
   }
   ```

Then, and for every update: `STELE_SERVER=user@host sh website/ship.sh`

Fonts: Libre Caslon Text, Inter and IBM Plex Mono, under the SIL Open Font
License (texts in `site/fonts/`).
