import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { insertUserSchema, type InsertUser } from "@db/schema";
import { useUser } from "@/hooks/use-user";
import { useToast } from "@/hooks/use-toast";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Loader2, AlertCircle } from "lucide-react";
import { EnvironmentNotice } from "@/components/Layout/EnvironmentBadge";
import { AppVersion } from "@/components/Layout/AppVersion";

interface AuthError {
  message: string;
  suggestion: string;
}

function AuthPage() {
  const [authError, setAuthError] = useState<AuthError | null>(null);
  const { login } = useUser();
  const { toast } = useToast();

  const form = useForm<InsertUser>({
    resolver: zodResolver(insertUserSchema),
    defaultValues: {
      username: "",
      password: "",
      roleId: 1, // Default role for login (not used)
    },
  });

  const onSubmit = async (data: InsertUser) => {
    try {
      setAuthError(null);
      console.log('Attempting authentication...', { username: data.username });

      const result = await login(data);
      if ('suggestion' in result) {
        setAuthError(result as AuthError);
        return;
      }
      toast({
        title: "Success",
        description: "Logged in successfully",
        variant: "success",
      });
    } catch (error: any) {
      console.error('Authentication error:', error);
      setAuthError({
        message: error.message || "Authentication failed",
        // Prefer the server's advice ("Check that PostgreSQL is running...")
        // over a generic retry line; fall back only when it sent none.
        suggestion: error.suggestion
          || "Please try again later. If the problem persists, contact support."
      });
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      {/*
        Which system this is comes before the form: the wrong answer here is expensive in
        both directions (a real stock adjustment typed into staging, or a "test" deletion
        on production). `EnvironmentNotice` answers it from `GET /api/environment`, i.e.
        from the server's own APP_ENV, not from the build.
      */}
      <div className="w-full max-w-md space-y-3">
        <EnvironmentNotice />
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Login</CardTitle>
            <CardDescription>
              Enter your credentials to access your account
            </CardDescription>
          </CardHeader>
          <CardContent>
            {authError && (
              <Alert variant="destructive" className="mb-4">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>{authError.message}</AlertTitle>
                <AlertDescription>
                  {authError.suggestion}
                </AlertDescription>
              </Alert>
            )}
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <FormField
                  control={form.control}
                  name="username"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Username</FormLabel>
                      <FormControl>
                        <Input 
                          {...field} 
                          autoComplete="username"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Password</FormLabel>
                      <FormControl>
                        <Input 
                          type="password" 
                          {...field} 
                          autoComplete="current-password"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  type="submit"
                  className="w-full"
                  disabled={form.formState.isSubmitting}
                >
                  {form.formState.isSubmitting && (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  )}
                  Login
                </Button>
              </form>
            </Form>
          </CardContent>
        </Card>
        {/* The release, before anyone has a session: "which build am I reporting a bug on?" */}
        <AppVersion className="block text-center" />
      </div>
    </div>
  );
}

export default AuthPage;