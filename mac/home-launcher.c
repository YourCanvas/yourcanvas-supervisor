#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static volatile sig_atomic_t child_pid = 0;

static void forward(int sig) {
  pid_t pid = child_pid;
  if (pid > 0) kill(pid, sig);
}

static void fail(const char *what, int err) {
  fprintf(stderr, "yourcanvas-home: %s failed: %s\n", what, strerror(err));
  exit(1);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: yourcanvas-home <program> [arg ...]\n");
    return 2;
  }

  sigset_t forwarded, saved;
  sigemptyset(&forwarded);
  sigaddset(&forwarded, SIGTERM);
  sigaddset(&forwarded, SIGINT);
  sigaddset(&forwarded, SIGHUP);
  // Block forwarded signals before installing handlers and spawning so none can race child_pid.
  if (sigprocmask(SIG_BLOCK, &forwarded, &saved) != 0) fail("sigprocmask", errno);

  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = forward;
  sigemptyset(&sa.sa_mask);
  if (sigaction(SIGTERM, &sa, NULL) != 0) fail("sigaction(SIGTERM)", errno);
  if (sigaction(SIGINT, &sa, NULL) != 0) fail("sigaction(SIGINT)", errno);
  if (sigaction(SIGHUP, &sa, NULL) != 0) fail("sigaction(SIGHUP)", errno);

  posix_spawnattr_t attr;
  int err = posix_spawnattr_init(&attr);
  if (err != 0) fail("posix_spawnattr_init", err);
  err = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  if (err != 0) fail("posix_spawnattr_setflags", err);
  err = posix_spawnattr_setsigmask(&attr, &saved);
  if (err != 0) fail("posix_spawnattr_setsigmask", err);
  err = posix_spawnattr_setsigdefault(&attr, &forwarded);
  if (err != 0) fail("posix_spawnattr_setsigdefault", err);

  pid_t pid = 0;
  err = posix_spawn(&pid, argv[1], NULL, &attr, &argv[1], environ);
  posix_spawnattr_destroy(&attr);
  if (err != 0) {
    fprintf(stderr, "yourcanvas-home: %s: %s\n", argv[1], strerror(err));
    return 127;
  }
  child_pid = pid;

  if (sigprocmask(SIG_SETMASK, &saved, NULL) != 0) fail("sigprocmask", errno);

  // Wait with WNOWAIT so the PID stays reserved until signals are blocked and child_pid is cleared.
  siginfo_t info;
  memset(&info, 0, sizeof info);
  while (waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT) < 0) {
    if (errno == EINTR) continue;
    fail("waitid", errno);
  }

  (void)sigprocmask(SIG_BLOCK, &forwarded, NULL);
  child_pid = 0;

  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno == EINTR) continue;
    fail("waitpid", errno);
  }

  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) {
    int sig = WTERMSIG(status);
    signal(sig, SIG_DFL);
    sigset_t one;
    sigemptyset(&one);
    sigaddset(&one, sig);
    (void)sigprocmask(SIG_UNBLOCK, &one, NULL);
    raise(sig);
    return 128 + sig;
  }
  return 1;
}
