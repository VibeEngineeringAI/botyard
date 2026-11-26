// SPDX-License-Identifier: BSD-2-Clause
/* Private prctl option for enrolling a single-threaded worker, version 1. */
#define BOTYARD_ENROLL_V1 0x42594401
/* An unknown prctl normally returns EINVAL. Only the loaded guard acknowledges enrollment. */
#define BOTYARD_ENROLLED_ERRNO 117 /* Linux EUCLEAN */
