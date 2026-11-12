#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int isolation(int port) {
  if (fcntl(3, F_GETFD) != -1 || errno != EBADF) return 10;
  char file[100];
  snprintf(file, sizeof file, "/proc/%d/fd/3", getppid());
  if (open(file, O_RDONLY) >= 0) return 11;
  if (ptrace(PTRACE_ATTACH, getppid(), 0, 0) != -1 || errno != EPERM) return 12;
  if (socket(AF_UNIX, SOCK_STREAM, 0) != -1 || errno != EPERM) return 13;
  if (unshare(CLONE_NEWUSER) != -1 || (errno != EPERM && errno != ENOSPC)) return 14;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 15;
  struct sockaddr_in host = { .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  if (connect(fd, (struct sockaddr *)&host, sizeof host) == 0) return 16;
  close(fd);
  fd = socket(AF_INET, SOCK_STREAM, 0);
  host.sin_port = 0;
  if (bind(fd, (struct sockaddr *)&host, sizeof host) < 0 || listen(fd, 1) < 0) return 17;
  socklen_t size = sizeof host;
  if (getsockname(fd, (struct sockaddr *)&host, &size) < 0) return 18;
  int peer = socket(AF_INET, SOCK_STREAM, 0);
  if (connect(peer, (struct sockaddr *)&host, sizeof host) < 0) return 19;
  int accepted = accept(fd, NULL, NULL);
  if (accepted < 0) return 20;
  close(accepted);
  close(peer);
  close(fd);
  return 0;
}

static int descendants(const char *mode) {
  int ready[2];
  if (pipe2(ready, O_CLOEXEC) < 0 || mkfifo("/work/release", 0600) < 0) return 30;
  pid_t first = fork();
  if (first < 0) return 31;
  if (first == 0) {
    close(ready[0]);
    if (setsid() < 0) _exit(32);
    pid_t daemon = fork();
    if (daemon < 0) _exit(33);
    if (daemon > 0) _exit(0);
    signal(SIGTERM, SIG_IGN);
    int file = open("/work/daemon-ready", O_CREAT | O_WRONLY | O_EXCL, 0600);
    if (file < 0 || dprintf(file, "%d\n", getpid()) <= 0) _exit(34);
    close(file);
    if (write(ready[1], "r", 1) != 1) _exit(35);
    close(ready[1]);
    for (;;) pause();
  }
  close(ready[1]);
  char token;
  if (read(ready[0], &token, 1) != 1 || waitpid(first, NULL, 0) < 0) return 36;
  close(ready[0]);
  if (strcmp(mode, "exit") == 0) {
    int gate = open("/work/release", O_RDONLY);
    if (gate < 0 || read(gate, &token, 1) != 1) return 37;
    close(gate);
    return 0;
  }
  for (;;) pause();
}

int main(int argc, char **argv) {
  if (argc < 3) return 40;
  if (strcmp(argv[1], "isolation") == 0) return isolation(atoi(argv[2]));
  return descendants(argv[1]);
}
