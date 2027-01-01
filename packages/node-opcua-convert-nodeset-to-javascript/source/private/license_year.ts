import fs from "node:fs";

/**
 * The last year of the Sterfive copyright range to write in a generated LICENSE file.
 *
 * An existing file keeps its year, so that the generated output does not depend on the
 * date of the run: CI regenerates the packages and refuses any difference. Only a new
 * file gets the current year.
 */
export function getLicenseEndYear(licenseFile: string): number {
    if (fs.existsSync(licenseFile)) {
        const match = fs.readFileSync(licenseFile, "utf8").match(/Copyright \(c\) 2022-(\d{4}) +Sterfive/);
        if (match) {
            return Number(match[1]);
        }
    }
    return new Date().getFullYear();
}
