import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


@pytest.fixture(autouse=True)
def _fresh_plan_cache():
    """Each test builds its own plans: many patch the engines, and a plan cached by another
    test (main._PLAN_CACHE) would hide the patch."""
    from app import main

    main._PLAN_CACHE.clear()
    main._CHECK_CACHE.clear()
    yield
    main._PLAN_CACHE.clear()
    main._CHECK_CACHE.clear()
