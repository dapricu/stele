# stele.lumirogue.com: plain files served by Caddy on :8080. Build context: this folder.
FROM caddy:2.11.2-alpine@sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d
# With cap_drop ALL and no-new-privileges the binary's file capability would stop it from starting; :8080 needs none.
RUN apk add --no-cache libcap && setcap -r /usr/bin/caddy && apk del libcap
COPY Caddyfile /etc/caddy/Caddyfile
COPY site /srv/site
