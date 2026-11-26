// SPDX-License-Identifier: GPL-2.0 OR BSD-2-Clause
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "protocol.h"

char _license[] SEC("license") = "Dual BSD/GPL";

/* Linux errno and VFS constants used by these LSM hooks. */
enum { BY_EPERM = 1, BY_ENOMEM = 12, BY_EACCES = 13, BY_ENOSYS = 38, BY_MAY_WRITE = 2 };
enum { BY_IFMT = 0170000, BY_IFDIR = 0040000, BY_IFREG = 0100000 };

struct assignment {
    __u64 directory;
    __u32 device;
};

struct {
    __uint(type, BPF_MAP_TYPE_TASK_STORAGE);
    __uint(map_flags, BPF_F_NO_PREALLOC);
    __type(key, int);
    __type(value, struct assignment);
} assignments SEC(".maps");

static __always_inline struct assignment *current_assignment(void)
{
    return bpf_task_storage_get(&assignments, bpf_get_current_task_btf(), NULL, 0);
}

SEC("lsm/task_prctl")
int BPF_PROG(by_enroll, int option, unsigned long a, unsigned long b,
             unsigned long c, unsigned long d, int ret)
{
    /* Preserve the incoming verdict for every other prctl, including Shirudo's own status query. */
    if (option != BOTYARD_ENROLL_V1 || (ret && ret != -BY_ENOSYS))
        return ret;
    struct task_struct *task = bpf_get_current_task_btf();
    if (current_assignment())
        return -BY_EPERM; /* the assignment lasts for this task's lifetime. */
    struct inode *dir = BPF_CORE_READ(task, fs, pwd.dentry, d_inode);
    struct assignment identity = {};
    if (BPF_CORE_READ_INTO(&identity.directory, dir, i_ino) ||
        BPF_CORE_READ_INTO(&identity.device, dir, i_sb, s_dev))
        return -BY_EACCES;
    if (!bpf_task_storage_get(&assignments, task, &identity, BPF_LOCAL_STORAGE_GET_F_CREATE))
        return -BY_ENOMEM;
    return -BOTYARD_ENROLLED_ERRNO;
}

SEC("lsm/task_alloc")
int BPF_PROG(by_inherit, struct task_struct *child, __u64 flags, int ret)
{
    if (ret)
        return ret;
    struct assignment *source = current_assignment();
    if (!source)
        return 0;
    struct assignment copy = *source;
    return bpf_task_storage_get(&assignments, child, &copy, BPF_LOCAL_STORAGE_GET_F_CREATE) ? 0 : -BY_ENOMEM;
}

/* The coordinator's data images, resize copies and live snapshots are direct children of one directory. */
static __always_inline int check_entry(struct dentry *entry)
{
    struct assignment *own = current_assignment();
    if (!own)
        return 0;
    struct inode *inode = BPF_CORE_READ(entry, d_inode);
    __u32 device;
    if (BPF_CORE_READ_INTO(&device, inode, i_sb, s_dev))
        return -BY_EACCES;
    if (device != own->device || BPF_CORE_READ(inode, i_ino) == own->directory)
        return 0;
    /* A hard link could present one disk under more than one computer directory. */
    if (BPF_CORE_READ(entry, d_parent, d_inode, i_ino) == own->directory &&
        (BPF_CORE_READ(inode, i_mode) & BY_IFMT) == BY_IFREG && BPF_CORE_READ(inode, i_nlink) == 1)
        return 0;
    return -BY_EACCES;
}

SEC("lsm/file_open")
int BPF_PROG(by_open, struct file *file, int ret)
{
    return ret ? ret : check_entry(BPF_CORE_READ(file, f_path.dentry));
}

SEC("lsm/file_receive")
int BPF_PROG(by_receive_fd, struct file *file, int ret)
{
    return ret ? ret : check_entry(BPF_CORE_READ(file, f_path.dentry));
}

/* VFS requires write permission on each affected directory for create, unlink and rename. */
SEC("lsm/inode_permission")
int BPF_PROG(by_dir_write, struct mnt_idmap *idmap, struct inode *inode, int mask, int ret)
{
    if (ret || !(mask & BY_MAY_WRITE))
        return ret;
    struct assignment *own = current_assignment();
    if (!own || (BPF_CORE_READ(inode, i_mode) & BY_IFMT) != BY_IFDIR)
        return 0;
    __u32 device;
    if (BPF_CORE_READ_INTO(&device, inode, i_sb, s_dev) ||
        (device == own->device && BPF_CORE_READ(inode, i_ino) != own->directory))
        return -BY_EACCES;
    return 0;
}

/* Only ordinary files are needed for host-side images. The trusted coordinator later reads them. */
static __always_inline int refuse_special_entry(struct inode *dir, int ret)
{
    if (ret)
        return ret;
    struct assignment *own = current_assignment();
    if (!own)
        return 0;
    __u32 device;
    return BPF_CORE_READ_INTO(&device, dir, i_sb, s_dev) || device == own->device ? -BY_EACCES : 0;
}

SEC("lsm/inode_link")
int BPF_PROG(by_link, struct mnt_idmap *idmap, struct dentry *old,
             struct inode *dir, struct dentry *new_entry, int ret)
{
    return refuse_special_entry(dir, ret);
}

SEC("lsm/inode_symlink")
int BPF_PROG(by_symlink, struct mnt_idmap *idmap, struct inode *dir,
             struct dentry *entry, const char *target, int ret)
{
    return refuse_special_entry(dir, ret);
}

SEC("lsm/inode_mknod")
int BPF_PROG(by_mknod, struct mnt_idmap *idmap, struct inode *dir,
             struct dentry *entry, umode_t mode, dev_t device, int ret)
{
    if ((mode & BY_IFMT) == BY_IFREG)
        return ret;
    return refuse_special_entry(dir, ret);
}

SEC("lsm/inode_setattr")
int BPF_PROG(by_setattr, struct mnt_idmap *idmap, struct dentry *entry, struct iattr *attrs, int ret)
{
    return ret ? ret : check_entry(entry);
}
