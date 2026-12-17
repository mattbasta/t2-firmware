#!/bin/sh
#
# Makes the keys and certificates that test/tls.js and test/https.js use. They
# are committed, so this is for changing them. Needs OpenSSL 3.4 or later.
#
# They protect nothing: both halves of every one are public.
#
# Valid from 2000, because a Tessel that has not asked a time server yet thinks
# it is 2016, and until 2099.
#
#   root.pem ── middle.pem ── server.pem (RSA; has middle.pem in it as well)
#      ├──────── server-ec.pem           (EC, for *.wild.example)
#      ├──────── client.pem, revoked.pem
#      └──────── expired.pem
#   stranger.pem                         (signed by itself)
#
set -eu
cd "$(dirname "$0")"

W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
DATES="-not_before 20000101000000Z -not_after 20991231235959Z"

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1-key.pem"; }

# sign <name> <issuer> <subject> <extensions> [dates]
sign() {
    printf 'basicConstraints=critical,CA:FALSE\n%b\n' "$4" > "$W/ext"
    openssl req -new -key "$1-key.pem" -subj "$3" |
        openssl x509 -req -CA "$2.pem" -CAkey "$2-key.pem" -extfile "$W/ext" ${5:-$DATES} -out "$1.pem"
}

key root
openssl req -x509 -new -key root-key.pem -subj "/O=T2 tests/CN=T2 test root" $DATES \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out root.pem

key middle
openssl req -new -key middle-key.pem -subj "/O=T2 tests/CN=T2 test middle" > "$W/csr"
printf 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n' > "$W/ext"
openssl x509 -req -in "$W/csr" -CA root.pem -CAkey root-key.pem -extfile "$W/ext" $DATES -out middle.pem

openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out server-key.pem
sign server middle "/O=T2 tests/CN=server.example" \
    'subjectAltName=DNS:localhost,DNS:server.example,IP:127.0.0.1,IP:::1\nextendedKeyUsage=serverAuth'
cp server.pem server-only.pem
cat middle.pem >> server.pem
openssl pkey -in server-key.pem -aes-256-cbc -passout pass:open-sesame -out server-key-encrypted.pem

key server-ec
sign server-ec root "/O=T2 tests/CN=wild.example" 'subjectAltName=DNS:*.wild.example'

key client
sign client root "/O=T2 tests/CN=a client" 'extendedKeyUsage=clientAuth'
key revoked
sign revoked root "/O=T2 tests/CN=a revoked client" 'extendedKeyUsage=clientAuth'
key expired
sign expired root "/O=T2 tests/CN=localhost" 'subjectAltName=DNS:localhost' \
    "-not_before 20000101000000Z -not_after 20010101000000Z"

key stranger
openssl req -x509 -new -key stranger-key.pem -subj "/O=T2 tests/CN=localhost" $DATES \
    -addext subjectAltName=DNS:localhost -out stranger.pem

# A list with one client on it.
printf '[ca]\ndefault_ca=c\n[c]\ndatabase=%s/index\ncrlnumber=%s/number\ndefault_md=sha256\n' "$W" "$W" > "$W/conf"
: > "$W/index"
echo 01 > "$W/number"
openssl ca -config "$W/conf" -cert root.pem -keyfile root-key.pem -revoke revoked.pem
# Revoked long ago, for the same reason as the dates above.
awk -F '\t' -v OFS='\t' '{ $3 = "000101000000Z"; print }' "$W/index" > "$W/index.new"
mv "$W/index.new" "$W/index"
openssl ca -config "$W/conf" -cert root.pem -keyfile root-key.pem -gencrl \
    -crl_lastupdate 20000101000000Z -crl_nextupdate 20991231235959Z -out revoked-list.pem

rm root-key.pem middle-key.pem
