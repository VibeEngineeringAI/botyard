// SPDX-License-Identifier: BSD-2-Clause
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sysexits.h>
#include <unistd.h>

#ifdef __linux__
#include <linux/types.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#ifdef __has_include
#  if __has_include(<linux/landlock.h>)
#    include <linux/landlock.h>
#  endif
#endif

/* Fallback UAPI definitions so compilation works across older kernel headers. */
#ifndef SYS_landlock_create_ruleset
#  define SYS_landlock_create_ruleset 444
#endif
#ifndef SYS_landlock_add_rule
#  define SYS_landlock_add_rule 445
#endif
#ifndef SYS_landlock_restrict_self
#  define SYS_landlock_restrict_self 446
#endif

#ifndef LANDLOCK_CREATE_RULESET_VERSION
#  define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
struct landlock_ruleset_attr {
    __u64 handled_access_fs;
};
enum landlock_rule_type {
    LANDLOCK_RULE_PATH_BENEATH = 1,
};
struct landlock_path_beneath_attr {
    __u64 allowed_access;
    __s32 parent_fd;
} __attribute__((packed));
#endif

#ifndef LANDLOCK_ACCESS_FS_EXECUTE
#  define LANDLOCK_ACCESS_FS_EXECUTE     (1ULL << 0)
#  define LANDLOCK_ACCESS_FS_WRITE_FILE  (1ULL << 1)
#  define LANDLOCK_ACCESS_FS_READ_FILE   (1ULL << 2)
#  define LANDLOCK_ACCESS_FS_READ_DIR    (1ULL << 3)
#  define LANDLOCK_ACCESS_FS_REMOVE_DIR  (1ULL << 4)
#  define LANDLOCK_ACCESS_FS_REMOVE_FILE (1ULL << 5)
#  define LANDLOCK_ACCESS_FS_MAKE_CHAR   (1ULL << 6)
#  define LANDLOCK_ACCESS_FS_MAKE_DIR    (1ULL << 7)
#  define LANDLOCK_ACCESS_FS_MAKE_REG    (1ULL << 8)
#  define LANDLOCK_ACCESS_FS_MAKE_SOCK   (1ULL << 9)
#  define LANDLOCK_ACCESS_FS_MAKE_FIFO   (1ULL << 10)
#  define LANDLOCK_ACCESS_FS_MAKE_BLOCK  (1ULL << 11)
#  define LANDLOCK_ACCESS_FS_MAKE_SYM    (1ULL << 12)
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER
#  define LANDLOCK_ACCESS_FS_REFER       (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#  define LANDLOCK_ACCESS_FS_TRUNCATE    (1ULL << 14)
#endif

#define LANDLOCK_FS_ABI_V1_ALL ( \
    LANDLOCK_ACCESS_FS_EXECUTE | \
    LANDLOCK_ACCESS_FS_WRITE_FILE | \
    LANDLOCK_ACCESS_FS_READ_FILE | \
    LANDLOCK_ACCESS_FS_READ_DIR | \
    LANDLOCK_ACCESS_FS_REMOVE_DIR | \
    LANDLOCK_ACCESS_FS_REMOVE_FILE | \
    LANDLOCK_ACCESS_FS_MAKE_CHAR | \
    LANDLOCK_ACCESS_FS_MAKE_DIR | \
    LANDLOCK_ACCESS_FS_MAKE_REG | \
    LANDLOCK_ACCESS_FS_MAKE_SOCK | \
    LANDLOCK_ACCESS_FS_MAKE_FIFO | \
    LANDLOCK_ACCESS_FS_MAKE_BLOCK | \
    LANDLOCK_ACCESS_FS_MAKE_SYM)

#define LANDLOCK_FS_FILE_ONLY ( \
    LANDLOCK_ACCESS_FS_EXECUTE | \
    LANDLOCK_ACCESS_FS_WRITE_FILE | \
    LANDLOCK_ACCESS_FS_READ_FILE | \
    LANDLOCK_ACCESS_FS_TRUNCATE)

static inline int sys_landlock_create_ruleset(const struct landlock_ruleset_attr *attr,
                                              size_t size, uint32_t flags)
{
    return (int)syscall(SYS_landlock_create_ruleset, attr, size, flags);
}

static inline int sys_landlock_add_rule(int ruleset_fd, enum landlock_rule_type rule_type,
                                        const void *rule_attr, uint32_t flags)
{
    return (int)syscall(SYS_landlock_add_rule, ruleset_fd, rule_type, rule_attr, flags);
}

static inline int sys_landlock_restrict_self(int ruleset_fd, uint32_t flags)
{
    return (int)syscall(SYS_landlock_restrict_self, ruleset_fd, flags);
}

static int add_path_rule(int ruleset_fd, const char *path, uint64_t access,
                         uint64_t handled_access, bool required)
{
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (!required && (errno == ENOENT || errno == ENOTDIR))
            return 0;
        fprintf(stderr, "botyard-landlock-worker: failed to open '%s': %s\n", path, strerror(errno));
        return -1;
    }

    struct stat st;
    if (fstat(fd, &st) != 0) {
        fprintf(stderr, "botyard-landlock-worker: fstat('%s') failed: %s\n", path, strerror(errno));
        close(fd);
        return -1;
    }

    uint64_t allowed = access & handled_access;
    if (!S_ISDIR(st.st_mode))
        allowed &= LANDLOCK_FS_FILE_ONLY;

    struct landlock_path_beneath_attr rule = {
        .allowed_access = allowed,
        .parent_fd = fd,
    };
    int rc = sys_landlock_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    int saved_errno = errno;
    close(fd);
    if (rc != 0) {
        fprintf(stderr, "botyard-landlock-worker: landlock_add_rule('%s') failed: %s\n",
                path, strerror(saved_errno));
        return -1;
    }
    return 0;
}

static int add_colon_paths(int ruleset_fd, const char *list, uint64_t access, uint64_t handled)
{
    if (!list || !*list)
        return 0;
    const char *p = list;
    while (*p) {
        const char *sep = strchr(p, ':');
        size_t len = sep ? (size_t)(sep - p) : strlen(p);
        if (len > 0 && len < PATH_MAX) {
            char buf[PATH_MAX];
            memcpy(buf, p, len);
            buf[len] = '\0';
            if (buf[0] == '/' && add_path_rule(ruleset_fd, buf, access, handled, false) != 0)
                return -1;
        }
        if (!sep)
            break;
        p = sep + 1;
    }
    return 0;
}

static bool is_root_path(const char *path)
{
    if (!path || *path != '/')
        return true;
    while (*path == '/')
        path++;
    return *path == '\0';
}

/*
 * Unprivileged VM worker launcher using Linux Landlock LSM + PR_SET_NO_NEW_PRIVS.
 * Invoked as Node's fork executable before Node starts threads or opens any disk.
 *
 * Environment:
 *   BOTYARD_WORKER_DIRECTORY  (required) Absolute path to this computer's assigned directory.
 *   BOTYARD_WORKER_NODE       (required) Absolute path to the Node executable.
 *   BOTYARD_LANDLOCK_MODE     (optional) "required" (default, requires ABI >= 3) or "best-effort".
 *   UNKERNEL_CACHE_DIR        (optional) Read-only guest image cache path (default: /opt/unkernel).
 *   BOTYARD_LANDLOCK_EXTRA_RO (optional) Colon-separated extra read-only+exec paths.
 */
int main(int argc, char **argv)
{
    const char *directory = getenv("BOTYARD_WORKER_DIRECTORY");
    const char *node = getenv("BOTYARD_WORKER_NODE");
    const char *mode_env = getenv("BOTYARD_LANDLOCK_MODE");
    const char *cache_dir = getenv("UNKERNEL_CACHE_DIR");
    const char *extra_ro = getenv("BOTYARD_LANDLOCK_EXTRA_RO");

    if (argc < 2 || !directory || *directory != '/' || !node || *node != '/') {
        fputs("botyard-landlock-worker: BOTYARD_WORKER_DIRECTORY, BOTYARD_WORKER_NODE, and script arg are required.\n",
              stderr);
        return EX_CONFIG;
    }

    bool require_landlock = true;
    if (mode_env && *mode_env) {
        if (strcmp(mode_env, "required") == 0) {
            require_landlock = true;
        } else if (strcmp(mode_env, "best-effort") == 0) {
            require_landlock = false;
        } else {
            fprintf(stderr, "botyard-landlock-worker: BOTYARD_LANDLOCK_MODE must be 'required' or 'best-effort' (got '%s').\n",
                    mode_env);
            return EX_CONFIG;
        }
    }

    char resolved_dir[PATH_MAX];
    if (!realpath(directory, resolved_dir) || is_root_path(resolved_dir)) {
        fprintf(stderr, "botyard-landlock-worker: invalid BOTYARD_WORKER_DIRECTORY '%s': %s\n",
                directory, strerror(errno ? errno : EINVAL));
        return EX_CONFIG;
    }

    struct stat dir_st;
    if (stat(resolved_dir, &dir_st) != 0 || !S_ISDIR(dir_st.st_mode)) {
        fprintf(stderr, "botyard-landlock-worker: BOTYARD_WORKER_DIRECTORY '%s' is not a directory.\n", resolved_dir);
        return EX_CONFIG;
    }

    /*
     * Enable NO_NEW_PRIVS: required for unprivileged landlock_restrict_self(2) and
     * preserved across execv(2) into the Node worker.
     *
     * Note on PR_SET_DUMPABLE: Linux resets a process's dumpable attribute back to 1
     * during an ordinary execv(2) of a readable non-setuid binary (such as `node`), so
     * calling prctl(PR_SET_DUMPABLE, 0) here does not persist into the Node child.
     * Protecting the parent server's /proc/<ppid>/environ and ptrace boundary therefore
     * belongs on the parent server process itself or via a separate UID/pod boundary
     * (e.g., running VM workers in the dedicated runner StatefulSet).
     */
    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) != 0) {
        perror("botyard-landlock-worker: prctl(PR_SET_NO_NEW_PRIVS, 1)");
        return EX_CONFIG;
    }

    int abi = sys_landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 0) {
        const char *reason = (errno == ENOSYS)
            ? "kernel does not support Landlock syscalls (requires Linux >= 6.2 for ABI >= 3)"
            : (errno == EOPNOTSUPP)
                ? "Landlock LSM is disabled in the running kernel"
                : strerror(errno);
        fprintf(stderr, "botyard-landlock-worker: Landlock unavailable (%s).\n", reason);
        if (require_landlock)
            return EX_CONFIG;
        fputs("botyard-landlock-worker: continuing in best-effort mode with NO_NEW_PRIVS only.\n",
              stderr);
    } else if (abi < 3 && require_landlock) {
        fprintf(stderr,
                "botyard-landlock-worker: Landlock ABI %d is below required ABI 3 "
                "(Linux >= 6.2 required so LANDLOCK_ACCESS_FS_TRUNCATE blocks truncating existing sibling files).\n",
                abi);
        return EX_CONFIG;
    } else {
        if (abi < 3) {
            fprintf(stderr,
                    "botyard-landlock-worker: warning: running in best-effort mode on Landlock ABI %d (< 3); "
                    "LANDLOCK_ACCESS_FS_TRUNCATE is not kernel-enforced and truncation of existing sibling files cannot be prevented.\n",
                    abi);
        }
        uint64_t handled = LANDLOCK_FS_ABI_V1_ALL;
        if (abi >= 2)
            handled |= LANDLOCK_ACCESS_FS_REFER;
        if (abi >= 3)
            handled |= LANDLOCK_ACCESS_FS_TRUNCATE;

        struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
        int ruleset_fd = sys_landlock_create_ruleset(&attr, sizeof(attr), 0);
        if (ruleset_fd < 0) {
            fprintf(stderr, "botyard-landlock-worker: landlock_create_ruleset failed: %s\n", strerror(errno));
            return EX_CONFIG;
        }

        const uint64_t ro_exec =
            LANDLOCK_ACCESS_FS_EXECUTE |
            LANDLOCK_ACCESS_FS_READ_FILE |
            LANDLOCK_ACCESS_FS_READ_DIR;
        const uint64_t ro_data =
            LANDLOCK_ACCESS_FS_READ_FILE |
            LANDLOCK_ACCESS_FS_READ_DIR;
        /*
         * Worker directory: allow reading, writing, creating, truncating, removing, and in-directory
         * atomic renaming of regular files (disk images, resize copies, snapshots).
         * Omit EXECUTE, MAKE_SYM, MAKE_SOCK, MAKE_FIFO, MAKE_CHAR, MAKE_BLOCK, and REFER.
         */
        const uint64_t rw_worker =
            LANDLOCK_ACCESS_FS_READ_FILE |
            LANDLOCK_ACCESS_FS_WRITE_FILE |
            LANDLOCK_ACCESS_FS_READ_DIR |
            LANDLOCK_ACCESS_FS_REMOVE_DIR |
            LANDLOCK_ACCESS_FS_REMOVE_FILE |
            LANDLOCK_ACCESS_FS_MAKE_REG |
            LANDLOCK_ACCESS_FS_MAKE_DIR |
            LANDLOCK_ACCESS_FS_TRUNCATE;

        static const char *const ro_exec_paths[] = {
            "/usr",
            "/lib",
            "/lib64",
            "/bin",
            "/sbin",
            "/app",
        };
        static const char *const ro_data_paths[] = {
            "/etc",
            "/opt/unkernel",
            "/proc/self",
        };

        int failed = 0;
        for (size_t i = 0; i < sizeof(ro_exec_paths) / sizeof(ro_exec_paths[0]); i++)
            failed |= add_path_rule(ruleset_fd, ro_exec_paths[i], ro_exec, handled, false);
        for (size_t i = 0; i < sizeof(ro_data_paths) / sizeof(ro_data_paths[0]); i++)
            failed |= add_path_rule(ruleset_fd, ro_data_paths[i], ro_data, handled, false);

        /* Allow the configured Node binary and guest cache if installed outside standard paths. */
        failed |= add_path_rule(ruleset_fd, node, ro_exec, handled, true);
        if (cache_dir && *cache_dir == '/')
            failed |= add_path_rule(ruleset_fd, cache_dir, ro_data, handled, false);
        failed |= add_colon_paths(ruleset_fd, extra_ro, ro_exec, handled);

        /* Standard pseudo-devices required by Node, libuv, OpenSSL, and e2fsprogs. */
        failed |= add_path_rule(ruleset_fd, "/dev/null",
                                LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE, handled, false);
        failed |= add_path_rule(ruleset_fd, "/dev/zero", LANDLOCK_ACCESS_FS_READ_FILE, handled, false);
        failed |= add_path_rule(ruleset_fd, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE, handled, false);
        failed |= add_path_rule(ruleset_fd, "/dev/random", LANDLOCK_ACCESS_FS_READ_FILE, handled, false);

        /* Grant read-write access ONLY to the computer's assigned directory. */
        failed |= add_path_rule(ruleset_fd, resolved_dir, rw_worker, handled, true);

        if (failed != 0) {
            close(ruleset_fd);
            return EX_CONFIG;
        }

        if (sys_landlock_restrict_self(ruleset_fd, 0) != 0) {
            fprintf(stderr, "botyard-landlock-worker: landlock_restrict_self failed: %s\n", strerror(errno));
            close(ruleset_fd);
            return EX_CONFIG;
        }
        close(ruleset_fd);

        /* Self-probe: own directory must remain readable, while its parent must be denied. */
        int own_fd = open(resolved_dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (own_fd < 0) {
            fprintf(stderr, "botyard-landlock-worker: self-probe could not open own directory '%s': %s\n",
                    resolved_dir, strerror(errno));
            return EX_CONFIG;
        }
        int parent_fd = openat(own_fd, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        int parent_errno = errno;
        close(own_fd);
        if (parent_fd >= 0) {
            close(parent_fd);
            fprintf(stderr, "botyard-landlock-worker: self-probe unexpectedly opened parent of '%s' (is it inside an allowed prefix?).\n",
                    resolved_dir);
            if (require_landlock)
                return EX_CONFIG;
        } else if (parent_errno != EACCES) {
            fprintf(stderr, "botyard-landlock-worker: unexpected parent probe error (%s).\n", strerror(parent_errno));
            if (require_landlock)
                return EX_CONFIG;
        }
    }

    argv[0] = (char *)node;
    execv(node, argv);
    perror("botyard-landlock-worker: execv");
    return EX_CONFIG;
}
#else
int main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    fputs("botyard-landlock-worker requires Linux with Landlock LSM support.\n", stderr);
    return EX_UNAVAILABLE;
}
#endif
