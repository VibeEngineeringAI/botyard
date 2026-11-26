// SPDX-License-Identifier: BSD-2-Clause
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sysexits.h>
#include <sys/stat.h>
#include <unistd.h>
#include "protocol.h"

/* Invoked as Node's fork executable. Enroll before Node can start threads or open a disk. */
int main(int argc, char **argv)
{
    const char *directory = getenv("BOTYARD_WORKER_DIRECTORY");
    const char *node = getenv("BOTYARD_WORKER_NODE");
    struct stat runtime, disk;
    if (argc < 2 || !directory || *directory != '/' || !node || *node != '/')
        return EX_CONFIG;
    int original_cwd = open(".", O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (original_cwd < 0 || chdir(directory) || stat(".", &disk) || stat(node, &runtime))
        return EX_CONFIG;
    if (disk.st_dev == runtime.st_dev) {
        fputs("The worker needs a data filesystem separate from Node.\n", stderr);
        return EX_CONFIG;
    }
    int parent = open("..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (parent < 0)
        return EX_CONFIG;
    close(parent);
    if (prctl(PR_SET_NO_NEW_PRIVS, 1L, 0L, 0L, 0L) ||
        prctl(BOTYARD_ENROLL_V1, 0L, 0L, 0L, 0L) != -1 || errno != BOTYARD_ENROLLED_ERRNO)
        return EX_CONFIG;
    /* Probe both sides of the actual file-open rule before the first boot request. */
    int own = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (own < 0 || open("..", O_RDONLY | O_DIRECTORY | O_CLOEXEC) != -1 || errno != EACCES)
        return EX_CONFIG;
    close(own);
    if (fchdir(original_cwd))
        return EX_CONFIG;
    close(original_cwd);
    argv[0] = (char *)node;
    execv(node, argv);
    perror("Starting the protected Botyard worker");
    return EX_CONFIG;
}
