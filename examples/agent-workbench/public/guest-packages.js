// Source artifacts are pinned independently of the Debian and tools disks.
export const guestPackages = {
  npm: {
    name: "npm.tgz",
    sha256: "5cd1e5ab971ea6333f910bc2d50700167c5ef4e66da279b2a3efc874c6b116e4",
    bytes: 2714270,
    source: "https://registry.npmjs.org/npm/-/npm-10.9.2.tgz",
  },
  wg: {
    name: "wireguard-tools.deb",
    sha256: "21b81518d3c06d9988603784ceed4f140412f5f1007073ea1d2930e5bd6d089f",
    bytes: 86552,
    source:
      "https://deb.debian.org/debian/pool/main/w/wireguard/wireguard-tools_1.0.20210914-3_arm64.deb",
  },
  wgGo: {
    name: "wireguard-go.deb",
    sha256: "fcb53fa683ea8d0640e675e9168fa4e4347ceb1abfaecc85edaf6ed06ee9b09a",
    bytes: 1002416,
    source:
      "https://deb.debian.org/debian/pool/main/w/wireguard-go/wireguard-go_0.0.20231211-1+b9_arm64.deb",
  },
};
