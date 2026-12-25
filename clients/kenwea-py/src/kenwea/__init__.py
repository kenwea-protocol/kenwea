"""The kenwea command: a front for kenwea-notary, which does all the work."""

from importlib.metadata import version

from kenwea_notary import cli


def main() -> int:
    engine = version("kenwea-notary")
    return cli.main(prog="kenwea", version=f"{version('kenwea')} (kenwea-notary {engine})")
