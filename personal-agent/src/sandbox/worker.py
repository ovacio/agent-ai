"""Доверенный адаптер файлов и shell. Передаётся через argv, не из рабочей папки."""
import errno
import json
import os
import re
import stat
import subprocess
import sys

ROOT = "/workspace"
SKILLS_ROOT = "/skills"
MAX_FILE = 1024 * 1024
MAX_TEXT = 20000
os.umask(0o077)


def text_arg(args, key, maximum=MAX_FILE):
    value = args.get(key)
    if not isinstance(value, str) or len(value.encode()) > maximum or "\0" in value:
        raise ValueError("Некорректный аргумент: " + key)
    return value


def parts(path, root=ROOT):
    if path == root:
        return []
    if path.startswith(root + "/"):
        path = path[len(root) + 1:]
    if path.startswith("/") or "\\" in path:
        raise ValueError("Нельзя выходить за пределы рабочей папки")
    result = []
    for part in path.split("/"):
        if part == "..":
            raise ValueError("Нельзя выходить за пределы рабочей папки")
        if part not in ("", "."):
            result.append(part)
    return result


def parent(path, create=False, root=ROOT):
    names = parts(path, root)
    if not names:
        raise ValueError("Нужно указать файл")
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in names[:-1]:
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd, names[-1]
    except BaseException:
        os.close(fd)
        raise


def open_file(path, write=False, create=False, root=ROOT):
    directory, name = parent(path, create, root)
    try:
        flags = os.O_RDWR if write else os.O_RDONLY
        if create:
            flags |= os.O_CREAT
        fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    finally:
        os.close(directory)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE:
        os.close(fd)
        raise ValueError("Разрешены только обычные файлы до 1 МиБ без жёстких ссылок")
    return os.fdopen(fd, "r+" if write else "r", encoding="utf-8")


def list_dir(path):
    fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in parts(path):
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        lines = []

        def visit(directory, indent="", depth=1):
            for name in sorted(os.listdir(directory)):
                if len(lines) >= 1000:
                    return
                if name in ("node_modules", ".git"):
                    continue
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    lines.append(indent + name + "/")
                    if depth < 3:
                        child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                        try:
                            visit(child, indent + "  ", depth + 1)
                        finally:
                            os.close(child)
                else:
                    lines.append(indent + name + (" [ссылка]" if stat.S_ISLNK(info.st_mode) else ""))

        visit(fd)
        return "\n".join(lines)[:MAX_TEXT] or "(папка пустая)"
    finally:
        os.close(fd)


def read_skills(requested=None):
    catalog = []
    for folder in sorted(os.listdir(SKILLS_ROOT)):
        if folder.startswith("."):
            continue
        try:
            with open_file(folder + "/SKILL.md", root=SKILLS_ROOT) as file:
                content = file.read()
        except FileNotFoundError:
            continue
        name = re.search(r"name:\s*(.+)", content)
        name = name[1].strip() if name else folder
        if requested is None:
            description = re.search(r"description:\s*(.+)", content)
            catalog.append({"name": name, "description": description[1].strip() if description else ""})
        elif requested == name:
            return content
    if requested is not None:
        raise ValueError("Навык не найден: " + requested)
    return json.dumps(catalog, ensure_ascii=False)


def execute(request):
    op, args = request["operation"], request["args"]
    if not isinstance(args, dict):
        raise ValueError("Аргументы должны быть объектом")
    if op == "list_skills":
        return read_skills()
    if op == "load_skill":
        return read_skills(text_arg(args, "name"))
    if op == "run_command":
        command = text_arg(args, "command", 8000)
        # Никакого наследования ключей, proxy, SSH_AUTH_SOCK, PYTHONPATH и т. п.
        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": ROOT, "TMPDIR": ROOT, "LANG": "C.UTF-8"}
        code = subprocess.call(["/bin/sh", "-c", command], cwd=ROOT, env=env, stdin=subprocess.DEVNULL)
        return code if code >= 0 else 128 - code
    path = text_arg(args, "path", 1024) if "path" in args else "."
    if op == "list_dir":
        return list_dir(path)
    if op not in ("read_file", "write_file", "edit_file"):
        raise ValueError("Инструмент запрещён")
    with open_file(path, op != "read_file", op == "write_file") as file:
        if op == "read_file":
            value = file.read(MAX_FILE + 1)
            if len(value.encode()) > MAX_FILE:
                raise ValueError("Файл слишком большой")
            return "\n".join(str(i) + "\t" + line for i, line in enumerate(value.splitlines(), 1))[:MAX_TEXT]
        if op == "write_file":
            value = text_arg(args, "content")
        else:
            old = text_arg(args, "old_text")
            new = text_arg(args, "new_text")
            if not old:
                raise ValueError("old_text не должен быть пустым")
            value = file.read(MAX_FILE + 1)
            matches = value.count(old)
            if matches != 1:
                raise ValueError(
                    "old_text найден " + str(matches) + " раз. Нужен ровно один фрагмент. "
                    "Прочитай файл и расширь old_text соседней строкой или заголовком раздела, "
                    "затем передай исправленные аргументы."
                )
            value = value.replace(old, new, 1)
        if len(value.encode()) > MAX_FILE:
            raise ValueError("Файл слишком большой")
        file.seek(0)
        file.write(value)
        file.truncate()
        return ("Файл записан: " if op == "write_file" else "Файл изменён: ") + path


if __name__ == "__main__":
    try:
        request = json.loads(sys.stdin.buffer.read(2 * MAX_FILE + 1))
        value = execute(request)
        if request["operation"] == "run_command":
            sys.exit(value)
        print(json.dumps({"result": value}, ensure_ascii=False))
    except Exception as error:
        # errno, пути и ошибки инструмента не содержат окружение управляющего процесса.
        if isinstance(error, OSError) and error.errno in (errno.EAGAIN, errno.ENOMEM, errno.EFBIG, errno.ENOSPC):
            print("Превышен лимит ресурсов песочницы", file=sys.stderr)
            sys.exit(153)
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
