// tslint:disable:no-console
async function main() {
    console.log("Hello World");
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
