// The ZIP archive API that Node 26 put in node:zlib is not built. zlib.js is
// written against these names, and takes them off the module when it has loaded
// (see the end of it).

'use strict';

const why = 'ZIP archives are not built';

module.exports = {
    ZipEntry: class ZipEntry {},
    ZipFile: class ZipFile {},
    ZipBuffer: class ZipBuffer {},
    createZipArchive: __native.omitted('zlib.createZipArchive', why),
    createZipArchiveSync: __native.omitted('zlib.createZipArchiveSync', why),
    zipFiles: __native.omitted('zlib.zipFiles', why),
    getMaxZipContentSize: __native.omitted('zlib.getMaxZipContentSize', why),
    setMaxZipContentSize: __native.omitted('zlib.setMaxZipContentSize', why)
};
