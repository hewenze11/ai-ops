"""The certificate generator has to be right the first time: agents pin it.

A wrong SAN or a pin that does not match the wire format is not a cosmetic bug
-- every agent refuses to connect, and the only escape is reissuing the CA.
So the tests check the properties the deployment depends on, including a real
TLS handshake where the pin is computed from the peer certificate the client
actually received.
"""
import os
import socket
import ssl
import threading

import pytest

from ai_ops.tls import init, pin_from_file, spki_pin


def _init(tmp_path, hosts):
    return init(str(tmp_path / "tls"), hosts)


def test_certificate_covers_every_host_given(tmp_path):
    info = _init(tmp_path, ["8.140.32.209", "controller.internal"])
    from cryptography import x509
    cert = x509.load_pem_x509_certificate((tmp_path / "tls" / "server.pem").read_bytes())
    san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert {str(name.value) for name in san} == {"8.140.32.209", "controller.internal"}
    assert info["hosts"] == ["8.140.32.209", "controller.internal"]


@pytest.mark.skipif(os.name != "posix", reason="Windows has no POSIX file modes")
def test_keys_are_not_world_readable(tmp_path):
    _init(tmp_path, ["10.0.0.5"])
    assert os.stat(tmp_path / "tls" / "ca.key").st_mode & 0o077 == 0
    assert os.stat(tmp_path / "tls" / "server.key").st_mode & 0o077 == 0


def test_the_chain_files_are_leaf_then_ca(tmp_path):
    _init(tmp_path, ["10.0.0.5"])
    chain = (tmp_path / "tls" / "fullchain.pem").read_text()
    assert chain.count("BEGIN CERTIFICATE") == 2
    # Leaf first: a TLS server sends its own certificate before the issuer.
    assert chain.index((tmp_path / "tls" / "server.pem").read_text().strip()) == 0


def test_rerunning_refuses_to_replace_the_ca(tmp_path):
    _init(tmp_path, ["10.0.0.5"])
    with pytest.raises(FileExistsError):
        init(str(tmp_path / "tls"), ["10.0.0.5"])
    # --force is the only way, because it invalidates every agent's pin at once.
    init(str(tmp_path / "tls"), ["10.0.0.5"], force=True)


def test_a_host_is_required(tmp_path):
    with pytest.raises(ValueError):
        init(str(tmp_path / "tls"), [])


def test_pin_matches_what_a_client_receives(tmp_path):
    """The pin must be computable from the peer's certificate, not just our file.

    A client verifies by hashing the certificate the server presents; if our
    helper hashed something else (the file bytes, the whole certificate instead
    of the key), every agent would reject a connection that is actually fine.
    """
    _init(tmp_path, ["127.0.0.1"])
    tls_dir = tmp_path / "tls"

    server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_ctx.load_cert_chain(str(tls_dir / "fullchain.pem"), str(tls_dir / "server.key"))
    left, right = socket.socketpair()
    errors = []

    def serve():
        # Only handshake failures matter here. An abort on close is a Windows
        # quirk of socketpair, not a property of the certificate.
        try:
            with server_ctx.wrap_socket(left, server_side=True) as conn:
                conn.sendall(b"y")
        except ssl.SSLError as problem:  # pragma: no cover - surfaced below
            errors.append(problem)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()

    client_ctx = ssl.create_default_context(cafile=str(tls_dir / "ca.pem"))
    with client_ctx.wrap_socket(right, server_hostname="127.0.0.1") as conn:
        der = conn.getpeercert(binary_form=True)
        # Trust only succeeds because ca.pem signed this leaf; a handshake
        # failure raises here instead of returning a certificate.
        assert conn.recv(1) == b"y"
    thread.join(timeout=5)
    assert not errors

    from cryptography import x509
    received = x509.load_der_x509_certificate(der)
    expected = (tls_dir / "pin").read_text().strip()
    assert spki_pin(received) == expected
    assert pin_from_file(tls_dir / "server.pem") == expected


def test_pin_survives_reissue_with_a_new_key(tmp_path):
    """Two different keys must not share a pin -- otherwise the pin proves nothing."""
    first = _init(tmp_path / "a", ["10.0.0.5"])["pin"]
    second = _init(tmp_path / "b", ["10.0.0.5"])["pin"]
    assert first.startswith("sha256/")
    assert first != second


def test_leaf_carries_key_identifiers(tmp_path):
    """A real OpenSSL client refused our first leaf: "Missing Authority Key Identifier".

    That is not cosmetic -- `ssl.create_default_context(cafile=...)` fails, which
    looks exactly like a wrong CA to the operator. The pair must be there.
    """
    from cryptography import x509
    _init(tmp_path, ["10.0.0.5"])
    leaf = x509.load_pem_x509_certificate((tmp_path / "tls" / "server.pem").read_bytes())
    ca = x509.load_pem_x509_certificate((tmp_path / "tls" / "ca.pem").read_bytes())
    aki = leaf.extensions.get_extension_for_class(x509.AuthorityKeyIdentifier).value
    ski = leaf.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
    ca_ski = ca.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
    assert aki.key_identifier == ca_ski.digest
    assert ski.digest is not None


def test_renew_keeps_the_pin_and_the_hosts(tmp_path):
    """A renewal that changed the key would unpin every agent at once."""
    from ai_ops.tls import renew
    info = _init(tmp_path, ["8.140.32.209", "controller.internal"])
    pin = (tmp_path / "tls" / "pin").read_text().strip()
    renewed = renew(str(tmp_path / "tls"), days=400)
    assert renewed["pin"] == pin == info["pin"]
    assert renewed["hosts"] == ["8.140.32.209", "controller.internal"]
    assert (tmp_path / "tls" / "pin").read_text().strip() == pin
    assert pin_from_file(tmp_path / "tls" / "server.pem") == pin


def test_renew_refuses_when_there_is_nothing_to_renew(tmp_path):
    from ai_ops.tls import renew
    with pytest.raises(FileNotFoundError):
        renew(str(tmp_path / "tls"))
