**behaviour change** file-transfer: `ClientFile.size()` and `openCount()` throw when the status is not Good or there is no
value, and `readFile` and `readOPCUAFile` throw when the file ends before its `Size`. They gave null, an empty file or a
cut file. A file with a `Size` of 0 is read to its end, up to 100 MB. (#2096)
