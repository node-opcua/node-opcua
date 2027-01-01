import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import should from "should";
import { getLicenseEndYear } from "../dist/private/license_year.js";

describe("year range of generated LICENSE files", () => {
    let folder: string;
    let licenseFile: string;
    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), "license-year-"));
        licenseFile = path.join(folder, "LICENSE");
    });
    afterEach(() => {
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it("keeps the year of an existing file, whatever the current date is", () => {
        fs.writeFileSync(
            licenseFile,
            "\nThe MIT License (MIT)\n\nCopyright (c) 2022-2023  Sterfive SAS\n\nCopyright (c) 2014-2022 Etienne Rossignon\n"
        );
        should(getLicenseEndYear(licenseFile)).eql(2023);
    });

    it("uses the current year for a new file", () => {
        should(getLicenseEndYear(licenseFile)).eql(new Date().getFullYear());
    });

    it("uses the current year when the existing file has no Sterfive year range", () => {
        fs.writeFileSync(licenseFile, "Copyright (c) 2014-2022 Etienne Rossignon\n");
        should(getLicenseEndYear(licenseFile)).eql(new Date().getFullYear());
    });
});
