from __future__ import annotations

import ast

import pytest

from aegis_ml.codesearch import dedented, python_body, query_of, safe_path, without_docstring


@pytest.mark.parametrize(
    ("doc", "query"),
    [
        ("Return the user with this id.\n\nArgs:\n  id: x", "Return the user with this id."),
        ("Opens a <b>file</b>\nfor reading.\n@param path the path", "Opens a file for reading."),
        ("Creates a {@link Foo} from the request body", "Creates a Foo from the request body"),
        ("Short one", None),
        ("See https://example.com for what this does", None),
        ("{@inheritDoc} plus some more words here", None),
        ("Возвращает имя текущего пользователя системы", None),
    ],
)
def test_query_is_the_first_paragraph(doc: str, query: str | None) -> None:
    assert query_of(doc) == query


def test_python_docstring_is_removed_and_the_code_still_parses() -> None:
    code = 'def f(self, a):\n        """Add one to a number.\n\n        Long text.\n        """\n        return a + 1'
    bare = without_docstring(code, "Add one to a number.\n\n        Long text.")
    assert bare is not None and "Add one" not in bare and "Long text" not in bare
    body = python_body(bare)
    assert body == "def f(self, a):\n    return a + 1"
    ast.parse(body)


def test_a_docstring_that_cannot_be_found_drops_the_function() -> None:
    assert without_docstring("def f():\n  pass", "Something else") is None


def test_helpers() -> None:
    assert dedented("public int f() {\n        return 1;\n    }") == "public int f() {\n    return 1;\n}"
    assert safe_path("a/b", "../x/y z.py") == "a/b/x/y_z.py"
