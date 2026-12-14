"""Make both coverage reports map every entry to exactly one repository file, or fail.

coverage.xml (Python) must have one empty <source> and repository-relative file names, so
the root __init__.py and plugin/__init__.py stay distinct. coverage/lcov.info (Node) is
rewritten in place from c8's absolute paths to repository-relative ones.
"""
import sys
import xml.etree.ElementTree as ET
from pathlib import Path


def python_sources(root: Path) -> set[str]:
    files = [root / '__init__.py', *(root / 'plugin').rglob('*.py')]
    return {f.relative_to(root).as_posix() for f in files if '__pycache__' not in f.parts}


def broker_sources(root: Path) -> set[str]:
    return {f.relative_to(root).as_posix() for f in (root / 'broker').glob('*.mts')
            if not f.name.endswith(('.test.mts', '.fixture.mts'))}


def compare(kind: str, names: list[str], expected: set[str]) -> list[str]:
    found = [f'{kind}: duplicate entry {n}' for n in sorted({n for n in names if names.count(n) > 1})]
    found += [f'{kind}: unexpected entry {n}' for n in sorted(set(names) - expected)]
    found += [f'{kind}: missing entry {n}' for n in sorted(expected - set(names))]
    return found


def check_xml(report: Path, root: Path) -> list[str]:
    tree = ET.parse(report)
    sources = [(node.text or '').strip() for node in tree.iter('source')]
    found = [] if sources == [''] else [f'coverage.xml: expected one empty <source>, got {sources!r}']
    return found + compare('coverage.xml', [n.get('filename', '') for n in tree.iter('class')], python_sources(root))


def relative(path: str, root: Path) -> str:
    candidate = Path(path)
    if candidate.is_absolute():
        candidate = candidate.resolve().relative_to(root)
    return candidate.as_posix()


def fix_lcov(report: Path, root: Path) -> list[str]:
    lines = report.read_text(encoding='utf-8').splitlines()
    try:
        lines = [f'SF:{relative(line[3:], root)}' if line.startswith('SF:') else line for line in lines]
    except ValueError as error:
        return [f'lcov.info: entry outside the repository: {error}']
    report.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return compare('lcov.info', [line[3:] for line in lines if line.startswith('SF:')], broker_sources(root))


def main(argv: list[str]) -> int:
    root = Path.cwd().resolve()
    xml_report = Path(argv[1] if len(argv) > 1 else 'coverage.xml')
    lcov_report = Path(argv[2] if len(argv) > 2 else 'coverage/lcov.info')
    found = check_xml(xml_report, root) + fix_lcov(lcov_report, root)
    for line in found:
        print(line, file=sys.stderr)
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
