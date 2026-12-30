/**
 * @module node-opcua-role-set-common
 *
 * Helpers for matching an `X509Subject` identity mapping rule against a
 * certificate subject, following the ordered Distinguished Name format
 * defined in OPC 10000-18 §4.4.3 (Table 10).
 */

/**
 * Subject attributes of a certificate, as exposed by
 * `exploreCertificate(...).tbsCertificate.subject` (node-opcua-crypto).
 */
export interface X509SubjectName {
    commonName?: string;
    organizationName?: string;
    /**
     * OU (2.5.4.11), as `node-opcua-crypto` actually reports it.
     *
     * Note the spelling. The OID table resolves this attribute to
     * `organizational`**Unit**`Name`, and the certificate parser keys its result
     * by that resolved name — so this is the property a parsed certificate
     * carries. Verified against a real certificate with `/OU=Plant`:
     *
     * ```
     * {"commonName":"operator-1","organizationName":"Sterfive",
     *  "organizationalUnitName":"Plant","countryName":"FR"}
     * ```
     */
    organizationalUnitName?: string;
    /**
     * @deprecated Misspelling of {@link X509SubjectName.organizationalUnitName}.
     *
     * A parsed certificate never carries this property, so reading it always
     * yielded `undefined` and the OU was silently dropped. Still accepted on
     * input for callers that build a subject by hand.
     */
    organizationUnitName?: string;
    localityName?: string;
    stateOrProvinceName?: string;
    countryName?: string;
    /**
     * These three are produced by the certificate parser — their OIDs resolve to
     * these names — but were absent from this interface, so they never reached
     * the criteria. Part 18 lists all three in Table 10.
     */
    domainComponent?: string;
    dnQualifier?: string;
    /** The DN's own `serialNumber` attribute (2.5.4.5), not the certificate's. */
    serialNumber?: string;
}

/**
 * Order of the X509 subject name attributes (OPC 10000-18 §4.4.3, Table 10).
 *
 * Only the attributes that {@link X509SubjectName} exposes are mappable here
 * (CN, O, OU, L, S, C). DC, dnQualifier and serialNumber are listed for
 * completeness/ordering but are not extracted from certificates.
 */
export const X509_SUBJECT_ORDER = ["CN", "O", "OU", "DC", "L", "S", "C", "dnQualifier", "serialNumber"];

/** Build the canonical `Name="Value"/...` string from ordered name/value pairs. */
export function canonicalizeX509Subject(pairs: Array<[string, string]>): string {
    return pairs
        .map((pair, index) => ({ pair, index }))
        .filter(({ pair }) => X509_SUBJECT_ORDER.includes(pair[0]))
        .sort((a, b) => {
            const d = X509_SUBJECT_ORDER.indexOf(a.pair[0]) - X509_SUBJECT_ORDER.indexOf(b.pair[0]);
            return d !== 0 ? d : a.index - b.index;
        })
        .map(({ pair }) => `${pair[0]}="${pair[1]}"`)
        .join("/");
}

/**
 * The longest `X509Subject` criteria this module reads. A distinguished name is far shorter; a
 * longer criteria matches no certificate.
 */
export const MAX_X509_SUBJECT_CRITERIA_LENGTH = 4096;

/** Parse a `CN="..."/O="..."` criteria String into ordered name/value pairs. */
export function parseX509SubjectCriteria(criteria: string): Array<[string, string]> {
    const pairs: Array<[string, string]> = [];
    if (criteria.length > MAX_X509_SUBJECT_CRITERIA_LENGTH) {
        return pairs;
    }
    // the lookbehind starts a name only at the first letter of a run of letters
    const re = /(?<![A-Za-z])([A-Za-z]+)\s*=\s*"([^"]*)"/g;
    for (const m of criteria.matchAll(re)) {
        pairs.push([m[1], m[2]]);
    }
    return pairs;
}

/**
 * Build ordered name/value pairs from a certificate subject.
 *
 * Every attribute the subject carries must appear: Part 18 has no wildcards, so
 * a pair silently left out here does not make matching *looser* — it makes the
 * two sides disagree, and a correctly written rule then matches nobody.
 */
export function certificateSubjectPairs(subject: X509SubjectName): Array<[string, string]> {
    const pairs: Array<[string, string]> = [];
    if (subject.commonName) pairs.push(["CN", subject.commonName]);
    if (subject.organizationName) pairs.push(["O", subject.organizationName]);
    // Both spellings: a parsed certificate carries `organizationalUnitName`,
    // while hand-built subjects in existing code may use the older misspelling.
    const organizationalUnit = subject.organizationalUnitName ?? subject.organizationUnitName;
    if (organizationalUnit) pairs.push(["OU", organizationalUnit]);
    if (subject.domainComponent) pairs.push(["DC", subject.domainComponent]);
    if (subject.localityName) pairs.push(["L", subject.localityName]);
    if (subject.stateOrProvinceName) pairs.push(["S", subject.stateOrProvinceName]);
    if (subject.countryName) pairs.push(["C", subject.countryName]);
    if (subject.dnQualifier) pairs.push(["dnQualifier", subject.dnQualifier]);
    if (subject.serialNumber) pairs.push(["serialNumber", subject.serialNumber]);
    return pairs;
}

export interface MatchX509SubjectOptions {
    /**
     * Also accept a plain Common Name as the criteria, compared against the
     * certificate's `commonName` only. Not OPC 10000-18 §4.4.3, and weaker: the
     * rule then matches every trusted certificate with that CN, whatever its
     * other attributes. Off by default.
     */
    acceptCommonNameOnly?: boolean;
}

/**
 * Test whether an `X509Subject` criteria matches a certificate subject.
 *
 * The criteria is the full ordered DN of OPC 10000-18 §4.4.3 (e.g.
 * `CN="Jane Doe"/O="ACME"`): **every** mappable subject attribute present in
 * the certificate must be present in the criteria and vice-versa. A plain
 * Common Name matches only with {@link MatchX509SubjectOptions.acceptCommonNameOnly}.
 */
export function matchX509Subject(criteria: string, subject: X509SubjectName, options: MatchX509SubjectOptions = {}): boolean {
    const trimmed = (criteria ?? "").trim();
    if (trimmed.length > MAX_X509_SUBJECT_CRITERIA_LENGTH) {
        return false;
    }
    if (/(?<![A-Za-z])[A-Za-z]+\s*=\s*"/.test(trimmed)) {
        return (
            canonicalizeX509Subject(certificateSubjectPairs(subject)) === canonicalizeX509Subject(parseX509SubjectCriteria(trimmed))
        );
    }
    if (!options.acceptCommonNameOnly || trimmed === "") {
        return false;
    }
    return (subject.commonName ?? "") === trimmed;
}
