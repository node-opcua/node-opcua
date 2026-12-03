/**
 * End-to-end test for the `role-set-admin` CLI: spawn it as a real subprocess
 * against the sample server and verify it administers Roles/Users over OPC UA.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import "should";
import { packagePath } from "node-opcua-test-helpers";
import { type SampleServerHandle, startSampleServer } from "../bin/sample_server_with_role_set.js";
import { packageRoot } from "./paths.js";

const port = 5006;

const execFileAsync = promisify(execFile);
// the shipped CLI now lives in its own package; drive its source via tsx
const CLI = packagePath("node-opcua-role-set-admin", "source", "cli.ts");

describe("role-set-admin CLI (e2e against the sample server)", function () {
    this.timeout(120000);

    let handle: SampleServerHandle;
    let endpoint: string;

    before(async () => {
        handle = await startSampleServer({ port });
        endpoint = handle.endpointUrl;
    });
    after(async () => {
        await handle?.shutdown();
    });

    /** Run the CLI as admin (via `node --import tsx`) and return stdout. */
    async function admin(...args: string[]): Promise<string> {
        const { stdout } = await execFileAsync(
            process.execPath,
            ["--import", "tsx", CLI, "-e", endpoint, "-u", "admin", "-p", "admin-pw1", ...args],
            { cwd: packageRoot, timeout: 60000 }
        );
        return stdout;
    }

    /** Run the CLI with the given arguments only; resolve with its exit code, stdout and stderr. */
    function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
        return new Promise((resolve) => {
            execFile(
                process.execPath,
                ["--import", "tsx", CLI, "-e", endpoint, ...args],
                { cwd: packageRoot, timeout: 60000 },
                (err, stdout, stderr) => {
                    const code = err ? ((err as { code?: number }).code ?? -1) : 0;
                    resolve({ code, stdout, stderr });
                }
            );
        });
    }

    it("list-roles shows the well-known Roles and their seeded identities", async () => {
        const out = await admin("list-roles");
        out.should.match(/SecurityAdmin/);
        out.should.match(/Operator/);
        // admin is seeded into SecurityAdmin -> appears in the identities column
        out.should.match(/SecurityAdmin.*identities:.*admin/s);
    });

    it("add-identity then list-roles reflects the new mapping", async () => {
        (await admin("add-identity", "Operator", "joe")).should.match(/✓ AddIdentity joe -> Operator: Good/);
        (await admin("show-role", "Operator")).should.match(/joe/);
    });

    it("add-user grants a Role, list-users shows it, remove-user cleans up", async () => {
        const added = await admin("add-user", "alice", "Alice-pw1", "-r", "Operator");
        added.should.match(/✓ AddUser 'alice': Good/);
        added.should.match(/identity alice -> Operator: Good/);

        (await admin("list-users")).should.match(/alice/);
        (await admin("remove-user", "alice")).should.match(/✓ RemoveUser 'alice': Good/);
    });

    it("add-role creates a Role without identities, remove-role deletes it", async () => {
        (await admin("add-role", "CliTestRole")).should.match(/✓ AddRole 'CliTestRole' -> .*: Good/);
        (await admin("show-role", "CliTestRole")).should.match(/\(no identities\)/);
        (await admin("list-roles")).should.match(/CliTestRole/);

        (await admin("remove-role", "CliTestRole")).should.match(/✓ RemoveRole 'CliTestRole': Good/);
        (await admin("list-roles")).should.not.match(/CliTestRole/);
    });

    it("remove-identity unmaps a UserName that add-identity mapped", async () => {
        (await admin("add-identity", "Engineer", "bob")).should.match(/✓ AddIdentity bob -> Engineer: Good/);
        (await admin("show-role", "Engineer")).should.match(/UserName: bob/);

        (await admin("remove-identity", "Engineer", "bob")).should.match(/✓ RemoveIdentity bob from Engineer: Good/);
        (await admin("show-role", "Engineer")).should.not.match(/bob/);
    });

    it("change-password changes the password of the connected user", async () => {
        (await admin("add-user", "carol", "Carol-pw1")).should.match(/✓ AddUser 'carol': Good/);
        try {
            const changed = await cli("-u", "carol", "-p", "Carol-pw1", "change-password", "Carol-pw1", "Carol-pw2");
            changed.stdout.should.match(/✓ ChangePassword: Good/);
            changed.code.should.eql(0);

            (await cli("-u", "carol", "-p", "Carol-pw2", "list-roles")).code.should.eql(0);
            const withOldPassword = await cli("-u", "carol", "-p", "Carol-pw1", "list-roles");
            withOldPassword.code.should.eql(1);
            withOldPassword.stderr.should.match(/^error: /);
        } finally {
            (await admin("remove-user", "carol")).should.match(/✓ RemoveUser 'carol': Good/);
        }
    });

    it("fails when a user name is given without a password and stdin is not a terminal", async () => {
        const result = await cli("-u", "admin", "list-roles");
        result.code.should.eql(1);
        result.stderr.should.match(/error: password required for 'admin': pass --password or run in an interactive terminal/);
    });

    it("connects anonymously when no user name is given", async () => {
        const result = await cli("list-roles");
        result.code.should.eql(0);
        result.stdout.should.match(/Anonymous/);
    });
});
