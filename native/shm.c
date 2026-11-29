// shm_open は可変長引数の関数で、JS の FFI から直接は安全に呼べないため薄く包む。
#include <fcntl.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

int emakicc_shm_write(const char *name, const void *data, size_t len) {
  int fd = shm_open(name, O_CREAT | O_RDWR | O_EXCL, 0600);
  if (fd < 0) return -1;
  if (ftruncate(fd, (off_t)len) != 0) { close(fd); shm_unlink(name); return -2; }
  void *p = mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (p == MAP_FAILED) { close(fd); shm_unlink(name); return -3; }
  memcpy(p, data, len);
  munmap(p, len);
  close(fd);
  return 0;
}

int emakicc_shm_unlink(const char *name) { return shm_unlink(name); }
