"""Every static bundle the app serves must also survive being packaged.

The failure this guards against is invisible from a source checkout: tests import
``ai_ops`` from the working tree, where every file exists by definition, so a
missing ``package-data`` entry passes the entire suite and only shows up as a 503
or a blank page on a real install. It happened once with
``ai_ops/console/governance/``.

So instead of asking the app "can you read this file", ask the packaging
metadata "will this file be in the wheel". That is the question that actually
breaks.
"""
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# (served directory, package that owns it, glob prefix inside that package,
#  suffixes that must ship). The console is prebuilt and lives beside the code,
# so its patterns hang off the ``ai_ops`` package with a path prefix rather than
# its own package name.
SERVED = [
    ("ai_ops/console/governance", "ai_ops.console.governance", "", {".html", ".css", ".js"}),
    ("ai_ops/console_web", "ai_ops", "console_web/", {".html", ".ico", ".txt"}),
    ("ai_ops/console_web/assets", "ai_ops", "console_web/assets/", {".js", ".css"}),
]


def _package_data():
    with (ROOT / "pyproject.toml").open("rb") as fh:
        return tomllib.load(fh)["tool"]["setuptools"]["package-data"]


def test_every_served_directory_is_declared_for_packaging():
    declared = _package_data()
    for directory, package, prefix, suffixes in SERVED:
        found = {p.suffix for p in (ROOT / directory).iterdir() if p.is_file()}
        expected = found & suffixes
        assert expected, f"{directory} serves nothing; update SERVED in this test"

        patterns = declared.get(package, [])
        for suffix in sorted(expected):
            assert f"{prefix}*{suffix}" in patterns, (
                f"{directory}/*{suffix} is served but {package} does not declare "
                f"'{prefix}*{suffix}' in [tool.setuptools.package-data]; the file "
                f"will be missing from the wheel and the page will break on a real "
                f"install"
            )


def test_governance_bundle_is_declared_distinctly_from_the_workbench():
    # A wildcard on the parent package does not reach subdirectories in
    # setuptools; the two must be listed separately or the deeper bundle is
    # silently dropped.
    declared = _package_data()
    assert "ai_ops.console.governance" in declared
    assert "ai_ops" in declared
