# node-opcua-local-discovery-server

A local discovery server made with node-opcua that you can easily deploy using npm or docker

## installing the LDS using npm

```
$ npm install -g node-opcua-local-discovery-server
$ lds --version
```

## running from NPX

```
$npx node-opcua-local-discovery-server --help
```

| Command             | type    | alias | default | comment                                                                           |
| ------------------- | ------- | ----- | ------- | --------------------------------------------------------------------------------- |
| --help              |         |       |         | display help message                                                              |
| --version           |         |       |         | display the node-opcua version used by the lds                                    |
| --alternateHostname |         |       |         | alternate compute name used when certificate is created (see note)                |
| --force             | boolean | -f    | false   | force the creation of the certificate (overwrite existing certificate) (see note) |
| --port              | number  | -p    | 4840    | the LDS tcp listening port                                                        |
| --tolerant          | boolean | -t    | false   | if set, the LDS automatically accepts the certificate of any server               |

notes!

-   LDS certificate is only created the first time he LDS program is run or if the certificate file cannot be found or if the `--force` argument is passed to the command line.

-   `alternateHostname` must be set appropriately when certificate is created.

-   by default, the LDS accepts the registration of a server only when the certificate of this server, or of the authority that signs it, is in the `trusted/certs` folder of the LDS. The certificate of a new server goes to the `rejected` folder.
-   the LDS displays the location of the `trusted` and `rejected` folders in the console.
-   to let a new server register, move its certificate file from the `rejected` folder to the `trusted/certs` folder. On a local disk, the LDS sees the file after a few seconds. With a folder that you mount in a Docker container, or a network folder, start the LDS again after you move the file.
-   use `--tolerant` on a test network only: the LDS then accepts the certificate of any server and adds it to the `trusted/certs` folder. These certificates stay in the folder when you start the LDS without `--tolerant`: remove the ones that you do not know.

```
#  docker run sterfive/lds:latest --help
Options:
  --version              Show version number                                                                               [boolean]
  --alternateHostname
  --help                 Show help                                                                                         [boolean]
  -n, --applicationName  the application name                                                                               [string]
  -p, --port             port to listen to (default: 4840)                                                                  [number]
  -f, --force            force recreation of LDS self-signed certification (taking into account alternateHostname)         [boolean]
  -t, --tolerant         automatically accept unknown registering server certificate                                       [boolean]
```

## running LDS in a docker container

### in the background

#### under linux

The LDS runs as the user `node` (uid 1000) of the image. This user must own the folder that you mount:

```
$ mkdir -p /temp/lds-config && sudo chown -R 1000:1000 /temp/lds-config
$ docker run -d -p 4840:4840 -v /temp/lds-config:/home/node/.config -e HOSTNAME=`hostname --fqdn` sterfive/lds:latest
```

#### on windows

```
$ docker run -d -p 4840:4840 -v C:\temp\lds-config:/home/node/.config -e HOSTNAME=%COMPUTERNAME% sterfive/lds:latest
```

#### from an image that runs as root

An older image runs as `root` and keeps its files in `/root/.config`. To keep the certificate and the `trusted` folder of the LDS:

1. on linux, change the owner of the folder on the host: `sudo chown -R 1000:1000 /temp/lds-config`;
2. mount the folder on `/home/node/.config` in place of `/root/.config`.

If you do not change the mount, the LDS makes a new certificate and starts with an empty `trusted` folder.

### interactively

if you want to run the lds interactively use `-it` instead of `-d` in the above commands.

#### passing argument

You can pass some command arguments to the LDS when you run it with docker. Simply add them after `lds`

#### checking the discovery server certificate

-   By using the `-v` command the generated certificate will be in a permanent drive of your docker host machine.
-   Next time you run the LDS the certificate will not be recreated if it exists already unless you use the `-f` command.
-   you can check that the certificate with openssl using this command:

```
openssl x509 -in c:\sterfive_config\node-opcua-local-discovery-server-nodejs\pki\local_discovery_server_certificate.pem -text
```
