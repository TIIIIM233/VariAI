"""Load ``examples/model.json`` and print every derived variable shape.

Run it straight from a checkout: ``python examples/demo.py``.  When the
package is installed (``pip install -e .``) the import below just works;
otherwise the example adds the checkout's ``src`` directory to the path.
"""

from pathlib import Path

try:
    from vari_ai import Document
except ModuleNotFoundError:  # straight from a checkout, without installing
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
    from vari_ai import Document

_MODEL = Path(__file__).with_name("model.json")


def main() -> None:
    """Load the example document and print one ``name: shape`` line per variable."""
    document = Document.load(_MODEL.read_text(encoding="utf-8"))
    for name, shape in document.shapes().items():
        print(f"{name}: {shape}")


if __name__ == "__main__":
    main()
