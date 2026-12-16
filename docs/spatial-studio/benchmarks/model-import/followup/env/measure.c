/* measure <timeout-seconds> <command> [args...]
 *
 * Runs the command, passes its output through, and prints one final line:
 *   {"measure":1,"exit":..,"signal":..,"timed_out":..,"wall_s":..,"user_s":..,"sys_s":..,
 *    "max_rss_kib":..,"cgroup_peak_bytes":..}
 * max_rss_kib is the largest resident set of any waited-for process in the command's tree.
 * cgroup_peak_bytes is memory.peak of the container's cgroup, which also counts page cache
 * and tmpfs. Build statically so the same binary runs in every benchmark image:
 *   gcc -O2 -static -o measure measure.c
 */
#include <signal.h>
#include <stdio.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t timed_out = 0;
static pid_t child = 0;

static void on_alarm(int sig) {
  (void)sig;
  timed_out = 1;
  if (child > 0) kill(-child, SIGKILL);
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: measure <timeout-seconds> <command> [args...]\n");
    return 2;
  }
  unsigned timeout = 0;
  sscanf(argv[1], "%u", &timeout);

  struct timespec start, end;
  clock_gettime(CLOCK_MONOTONIC, &start);
  child = fork();
  if (child == 0) {
    setpgid(0, 0);
    execvp(argv[2], argv + 2);
    perror("execvp");
    _exit(127);
  }
  setpgid(child, child);
  struct sigaction sa = {0};
  sa.sa_handler = on_alarm;
  sigaction(SIGALRM, &sa, NULL);
  alarm(timeout);

  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
  }
  alarm(0);
  clock_gettime(CLOCK_MONOTONIC, &end);

  struct rusage ru;
  getrusage(RUSAGE_CHILDREN, &ru);
  long long peak = -1;
  FILE *f = fopen("/sys/fs/cgroup/memory.peak", "r");
  if (f) {
    if (fscanf(f, "%lld", &peak) != 1) peak = -1;
    fclose(f);
  }
  fflush(stdout);
  printf("\n{\"measure\":1,\"exit\":%d,\"signal\":%d,\"timed_out\":%s,\"wall_s\":%.4f,\"user_s\":%.3f,"
         "\"sys_s\":%.3f,\"max_rss_kib\":%ld,\"cgroup_peak_bytes\":%lld}\n",
         WIFEXITED(status) ? WEXITSTATUS(status) : -1, WIFSIGNALED(status) ? WTERMSIG(status) : 0,
         timed_out ? "true" : "false",
         (end.tv_sec - start.tv_sec) + (end.tv_nsec - start.tv_nsec) / 1e9,
         ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6, ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6,
         ru.ru_maxrss, peak);
  return 0;
}
