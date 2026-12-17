"""TLS material for one controller, without a domain and without a public CA.

Why this exists
---------------
Two audiences want TLS, and only one of them needs a name:

* **Agents and federation members** are our own programs. They do not need a
  public CA -- a private CA plus a certificate whose SAN is the controller's IP
  is enough, and *pinning* that certificate is stronger than a public one: a
  public CA certifies that you own a domain, not that this machine is the one
  you registered. This is the kubeadm model (cluster CA + CA-cert hash at join).
* **Browsers** trust only built-in CAs. That is the one case where a public
  name and a public certificate are required, and this module does not solve it
  -- see docs/operations.md for that path.

What it produces
----------------
``ca.key`` / ``ca.pem``      the private authority, keep ``ca.key`` offline
``server.key`` / ``server.pem``  the leaf, SAN = every ``--host`` given
``pin``                       ``sha256/<base64>`` over the leaf's SPKI

The pin is what an agent stores: it is short, it survives reissuing the leaf
with the same key, and it does not depend on hostname matching (which agents
cannot do reliably against a bare IP behind NAT).
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import ipaddress
import os
import sys
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

KEY_BITS = 2048
# 825 days is the longest a public CA may issue; for a private CA the number is
# ours to choose, but keeping it makes any future move to ACME painless.
DEFAULT_DAYS = 825
CA_DAYS = 3650


def _write_private(path: Path, data: bytes) -> None:
    """Private keys land 0600 from the first byte, not after a chmod window."""
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    # Windows ignores the mode passed to os.open; on POSIX this is a no-op that
    # also covers an existing file that had wider permissions.
    if os.name == "posix":
        os.chmod(str(path), 0o600)


def _write_public(path: Path, data: bytes) -> None:
    path.write_bytes(data)


def _san(hosts: list[str]) -> x509.SubjectAlternativeName:
    entries: list[x509.GeneralName] = []
    for host in hosts:
        try:
            entries.append(x509.IPAddress(ipaddress.ip_address(host)))
        except ValueError:
            entries.append(x509.DNSName(host))
    return x509.SubjectAlternativeName(entries)


def create_authority(out: Path, days: int = CA_DAYS, common_name: str = "ai-ops controller CA"):
    key = rsa.generate_private_key(public_exponent=65537, key_size=KEY_BITS)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=days))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        # Key identifiers are not decoration: OpenSSL refuses a leaf whose issuer
        # has no AKI/SKI pair when strict checking is on ("Missing Authority Key
        # Identifier"), which is exactly what a real client hit first.
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=False,
                data_encipherment=False, key_agreement=False, key_cert_sign=True,
                crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )
    _write_private(out / "ca.key", key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    _write_public(out / "ca.pem", cert.public_bytes(serialization.Encoding.PEM))
    return key, cert


def issue_server_cert(ca_key, ca_cert, hosts: list[str], out: Path, days: int = DEFAULT_DAYS,
                      key=None):
    """Issue the leaf. Pass ``key`` to reuse one: the pin is over the public key,
    so reusing it is what makes renewal invisible to every agent."""
    if not hosts:
        raise ValueError("at least one --host is required: agents connect by IP or name")
    key = key or rsa.generate_private_key(public_exponent=65537, key_size=KEY_BITS)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, hosts[0])])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=days))
        .add_extension(_san(hosts), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),
            critical=False,
        )
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=True,
                data_encipherment=False, key_agreement=False, key_cert_sign=False,
                crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    _write_private(out / "server.key", key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    _write_public(out / "server.pem", cert.public_bytes(serialization.Encoding.PEM))
    # Serving the chain (leaf + CA) is what stops "unable to get local issuer"
    # on clients that were given ca.pem but not the full bundle.
    _write_public(out / "fullchain.pem",
                  cert.public_bytes(serialization.Encoding.PEM)
                  + ca_cert.public_bytes(serialization.Encoding.PEM))
    return key, cert


def spki_pin(cert: x509.Certificate) -> str:
    """``sha256/<base64>`` over the SubjectPublicKeyInfo, the HPKP shape.

    Pinning the public key rather than the certificate means reissuing the leaf
    with the same key does not break every agent at once; it also means the pin
    is computable from the certificate the server actually presents, which is
    what the tests assert.
    """
    spki = cert.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return "sha256/" + base64.b64encode(hashlib.sha256(spki).digest()).decode()


def pin_from_file(path: str | os.PathLike) -> str:
    data = Path(path).read_bytes()
    try:
        cert = x509.load_pem_x509_certificate(data)
    except ValueError:
        cert = x509.load_der_x509_certificate(data)
    return spki_pin(cert)


def init(out_dir: str | os.PathLike, hosts: list[str], days: int = DEFAULT_DAYS,
         ca_days: int = CA_DAYS, force: bool = False) -> dict:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    existing = [name for name in ("ca.key", "ca.pem", "server.key", "server.pem")
                if (out / name).exists()]
    # Replacing the CA invalidates every agent's pin at once, so it must be an
    # explicit act, never a rerun of an install script.
    if existing and not force:
        raise FileExistsError("refusing to overwrite %s in %s (use --force)" %
                              (", ".join(existing), out))
    ca_key, ca_cert = create_authority(out, days=ca_days)
    _, server = issue_server_cert(ca_key, ca_cert, hosts, out, days=days)
    pin = spki_pin(server)
    (out / "pin").write_text(pin + "\n", encoding="utf-8")
    return {
        "dir": str(out),
        "hosts": hosts,
        "pin": pin,
        "ca": str(out / "ca.pem"),
        "cert": str(out / "server.pem"),
        "chain": str(out / "fullchain.pem"),
        "key": str(out / "server.key"),
        "not_after_days": days,
    }


def renew(out_dir: str | os.PathLike, days: int = DEFAULT_DAYS) -> dict:
    """Reissue the leaf with the existing CA and the existing server key.

    Keeping the key is the whole point: the pin is a hash of the public key, so
    agents that were pinned before renewal keep working without a config change.
    The hosts come from the current certificate -- renewal must not silently
    narrow or widen what the leaf is valid for.
    """
    out = Path(out_dir)
    required = ("ca.key", "ca.pem", "server.key", "server.pem")
    missing = [name for name in required if not (out / name).exists()]
    if missing:
        raise FileNotFoundError(
            "nothing to renew in %s: missing %s (run `ai-ops-tls init --host ...` first)"
            % (out, ", ".join(missing)))
    ca_key = serialization.load_pem_private_key((out / "ca.key").read_bytes(), password=None)
    ca_cert = x509.load_pem_x509_certificate((out / "ca.pem").read_bytes())
    key = serialization.load_pem_private_key((out / "server.key").read_bytes(), password=None)
    current = x509.load_pem_x509_certificate((out / "server.pem").read_bytes())
    names = current.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    hosts = [str(entry.value) for entry in names]
    _, server = issue_server_cert(ca_key, ca_cert, hosts, out, days=days, key=key)
    pin = spki_pin(server)
    (out / "pin").write_text(pin + "\n", encoding="utf-8")
    return {
        "dir": str(out),
        "hosts": hosts,
        "pin": pin,
        "ca": str(out / "ca.pem"),
        "cert": str(out / "server.pem"),
        "chain": str(out / "fullchain.pem"),
        "key": str(out / "server.key"),
        "not_after_days": days,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ai-ops-tls",
                                     description="create a private CA and a controller certificate")
    parser.add_argument("command", nargs="?", choices=("init", "renew"),
                        help="init: new CA and leaf; renew: reissue the leaf with the same key")
    parser.add_argument("--host", action="append", default=[],
                        help="IP or DNS name the certificate must be valid for (repeatable)")
    parser.add_argument("--dir", default="/opt/ai-ops/tls")
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS)
    parser.add_argument("--ca-days", type=int, default=CA_DAYS)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--pin", metavar="CERT", help="print the pin of an existing certificate")
    args = parser.parse_args(argv)

    if args.pin:
        print(pin_from_file(args.pin))
        return 0
    if args.command == "renew":
        if args.host:
            parser.error("renew keeps the hosts of the current certificate; --host is only for init")
        try:
            info = renew(args.dir, days=args.days)
        except FileNotFoundError as problem:
            print(str(problem), file=sys.stderr)
            return 2
        print("certificate : %s" % info["cert"])
        print("chain       : %s" % info["chain"])
        print("valid for   : %s on %s days (same key: pin unchanged)" % (
            ", ".join(info["hosts"]), info["not_after_days"]))
        print("pin         : %s" % info["pin"])
        print("reload the reverse proxy so it serves the new leaf")
        return 0
    if args.command != "init" and not args.host:
        parser.error("nothing to do: pass `init --host <ip>`, `renew`, or `--pin <cert>`")
    try:
        info = init(args.dir, args.host, days=args.days, ca_days=args.ca_days, force=args.force)
    except (FileExistsError, ValueError) as problem:
        print(str(problem), file=sys.stderr)
        return 2
    print("certificate : %s" % info["cert"])
    print("chain       : %s" % info["chain"])
    print("key         : %s (0600)" % info["key"])
    print("ca          : %s -- keep ca.key offline; agents only need this to verify" % info["ca"])
    print("valid for   : %s on %s" % (", ".join(info["hosts"]), info["not_after_days"]))
    print()
    print("pin the agents to:")
    print("  AI_OPS_TLS_PIN=%s" % info["pin"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
