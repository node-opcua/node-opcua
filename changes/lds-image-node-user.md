**breaking** LDS docker image: it runs as the user `node`. Mount `/home/node/.config` in place of `/root/.config`, and on linux
give the host folder to uid 1000. The encrypted RoleSet archive sets its GCM tag length to 16 bytes: a shorter tag is refused on
every Node.js version. (#2067)
