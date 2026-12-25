"""The Kenwea notary's signed record of a PyPI or npm package, verified here.

>>> from kenwea_notary import check
>>> result = check("requests", fail_on=["network", "credentials"])
>>> result.verified, result.exit_code, result.facts["level"]
"""

from ._check import Result, check
from ._gates import GATES
from ._net import VERSION as __version__
from ._spec import UsageError

__all__ = ["GATES", "Result", "UsageError", "__version__", "check"]
